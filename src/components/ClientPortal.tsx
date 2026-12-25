import { FormEvent, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Banknote,
  Building2,
  CheckCircle2,
  FileSpreadsheet,
  FlaskConical,
  Plus,
  UserPlus,
  XCircle,
} from 'lucide-react';
import {
  BankAccount,
  Client,
  Contract,
  DispatchTrip,
  HealthFacility,
  MonthlyPlan,
  PortalInviteLink,
  SettlementLedgerEntry,
  TenantUser,
  TenantWorkspaceData,
  WaterQualityTest,
  WaterSource,
} from '../types/erp';
import {
  checkWaterQualityTestBounds,
  projectBankAccountForRole,
  projectQualityTestForRole,
  projectSettlementForRole,
  projectTripForClient,
  projectUserSafe,
  projectWaterSourceForRole,
} from '../utils/wtsFivePortal';
import { CreateInviteFormPayload, PortalInvitesManager } from './PortalInvitesManager';

import { WorkbookAdapterProfile } from '../utils/excelAdapters';
import { useI18n } from '../i18n/I18nContext';
import { AuthenticatedSession } from '../services/authService';
import { PartnerStatementCard } from './PartnerStatementCard';
import { PortalAccountPanel } from './PortalAccountPanel';

interface ClientPortalProps {
  workspace?: TenantWorkspaceData;
  client: Client | undefined;
  contracts: Contract[];
  facilities: HealthFacility[];
  waterSources: WaterSource[];
  qualityTests: WaterQualityTest[];
  monthlyPlans: MonthlyPlan[];
  dispatchTrips: DispatchTrip[];
  beneficiaryUsers: TenantUser[];
  bankAccounts: BankAccount[];
  settlementLedger: SettlementLedgerEntry[];
  portalInvites?: PortalInviteLink[];
  isWriteBlocked: boolean;
  session?: AuthenticatedSession | null;
  onSessionPatched?: (patch: Partial<AuthenticatedSession>) => void;
  onOpenExcelAdapter?: (profile: WorkbookAdapterProfile) => void;
  onReviewLabTest: (payload: {
    testId: string;
    decision: 'approved' | 'rejected';
  }) => { ok: boolean; error?: string };
  onCreateBeneficiaryUser: (payload: {
    clientId: string;
    beneficiaryId: number;
    fullName: string;
    email: string;
    generateTempPassword?: boolean;
    mustChangePassword?: boolean;
  }) =>
    | { ok: boolean; temporaryPassword?: string; error?: string }
    | Promise<{ ok: boolean; temporaryPassword?: string; error?: string }>;
  onToggleGreenLight: (tripId: string) => { ok: boolean; error?: string };
  onCreateInvite?: (payload: CreateInviteFormPayload) =>
    | {
        ok: boolean;
        invite?: PortalInviteLink;
        error?: string;
      }
    | Promise<{
        ok: boolean;
        invite?: PortalInviteLink;
        error?: string;
      }>;
  onRevokeInvite?: (inviteId: string) =>
    | { ok: boolean; error?: string }
    | Promise<{ ok: boolean; error?: string }>;
  onResendInvite?: (inviteId: string, ttlHours?: number) =>
    | { ok: boolean; invite?: PortalInviteLink; error?: string }
    | Promise<{ ok: boolean; invite?: PortalInviteLink; error?: string }>;
  onOpenPreviewInvite?: (invite: PortalInviteLink) => void;
}

export function ClientPortal({
  workspace,
  client,
  contracts,
  facilities,
  waterSources,
  qualityTests,
  monthlyPlans,
  dispatchTrips,
  beneficiaryUsers,
  bankAccounts,
  settlementLedger,
  portalInvites = [],
  isWriteBlocked,
  session = null,
  onSessionPatched,
  onOpenExcelAdapter,
  onReviewLabTest,
  onCreateBeneficiaryUser,
  onToggleGreenLight,
  onCreateInvite,
  onRevokeInvite,
  onResendInvite,
  onOpenPreviewInvite,
}: ClientPortalProps) {
  const { t } = useI18n();
  const [showAddBenUser, setShowAddBenUser] = useState(false);
  const [benFullName, setBenFullName] = useState('');
  const [benEmail, setBenEmail] = useState('');
  const [benFacilityId, setBenFacilityId] = useState<string>('');
  const [issuedTempPassword, setIssuedTempPassword] = useState<{ email: string; password: string } | null>(null);
  const [feedback, setFeedback] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  const myContracts = useMemo(
    () => (client ? contracts.filter((c) => c.clientId === client.clientId) : []),
    [contracts, client],
  );
  const myFacilities = useMemo(
    () => (client ? facilities.filter((f) => f.clientId === client.clientId) : []),
    [facilities, client],
  );

  // Zero-knowledge projections (no subcontractor, driver, plate, source owner/cost, or margins)
  const mySources = useMemo(
    () => waterSources.map((s) => projectWaterSourceForRole(s, 'client_portal')),
    [waterSources],
  );
  const myTests = useMemo(() => {
    if (!client) return [];
    return qualityTests
      .filter((t) => t.clientId === client.clientId)
      .map((t) => projectQualityTestForRole(t, 'client_portal'));
  }, [qualityTests, client]);

  const myPlans = useMemo(
    () => (client ? monthlyPlans.filter((p) => p.clientId === client.clientId) : []),
    [monthlyPlans, client],
  );

  const myTrips = useMemo(() => {
    if (!client) return [];
    return dispatchTrips
      .filter((t) => t.clientId === client.clientId)
      .map((t) =>
        projectTripForClient(
          t,
          facilities.find((f) => f.id === t.beneficiaryId),
        ),
      );
  }, [dispatchTrips, client, facilities]);

  const mySettlements = useMemo(() => {
    if (!client) return [];
    return settlementLedger
      .filter((s) => s.clientId === client.clientId)
      .map((s) => projectSettlementForRole(s, 'client_portal'));
  }, [settlementLedger, client]);

  const vendorBankAccounts = useMemo(
    () =>
      bankAccounts
        .map((b) => projectBankAccountForRole(b, 'client_portal'))
        .filter((b): b is BankAccount => b !== null),
    [bankAccounts],
  );

  const myBeneficiaryLogins = useMemo(() => {
    if (!client) return [];
    return beneficiaryUsers
      .filter((u) => u.clientId === client.clientId && u.role === 'beneficiary_portal')
      .map(projectUserSafe);
  }, [beneficiaryUsers, client]);

  if (!client) {
    return (
      <div className="space-y-6">
        <div className="rounded-lg border border-slate-800 bg-[#0F172A] p-6 text-start space-y-2">
          <h3 className="text-sm font-semibold text-slate-100">{t('portalEmpty.clientTitle')}</h3>
          <p className="text-xs text-slate-400">{t('portalEmpty.clientBody')}</p>
        </div>
        <PortalAccountPanel
          session={session}
          activeRole="client_portal"
          orgName={session?.orgName ?? t('role.client_portal')}
          isWriteBlocked={isWriteBlocked}
          onSessionPatched={onSessionPatched}
          compact
        />
      </div>
    );
  }

  async function handleProvisionBeneficiary(e: FormEvent) {
    e.preventDefault();
    if (!client) return;
    setFeedback(null);
    setIssuedTempPassword(null);
    if (isWriteBlocked) {
      setFeedback({ kind: 'err', text: t('users.feedback.writeBlocked') });
      return;
    }
    const targetFacId = Number(benFacilityId || myFacilities[0]?.id || 0);
    if (!targetFacId) {
      setFeedback({ kind: 'err', text: t('clientPortal.noFacilitiesHint') });
      return;
    }
    const cleanEmail = benEmail.trim().toLowerCase();
    const res = await Promise.resolve(
      onCreateBeneficiaryUser({
        clientId: client.clientId,
        beneficiaryId: targetFacId,
        fullName: benFullName.trim(),
        email: cleanEmail,
        generateTempPassword: true,
        mustChangePassword: true,
      }),
    );
    if (res.ok) {
      setBenFullName('');
      setBenEmail('');
      if (res.temporaryPassword) {
        setIssuedTempPassword({ email: cleanEmail, password: res.temporaryPassword });
      }
      setFeedback({
        kind: 'ok',
        text: t('users.feedback.created', {
          role: t('role.beneficiary_portal'),
          email: cleanEmail,
        }),
      });
    } else {
      setFeedback({ kind: 'err', text: res.error ?? t('feedback.error') });
    }
  }

  const pendingTests = myTests.filter((t) => t.clientApprovalStatus === 'pending');
  const confirmedTrips = myTrips.filter((t) => t.beneficiaryStatus === 'confirmed');
  const totalArUsd = mySettlements.reduce((sum, s) => sum + (s.clientAmountUsd ?? 0), 0);

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="text-start">
          <div className="text-xs font-mono text-slate-400">
            <span className="dir-ltr">{client.clientCode}</span> · {t('clientPortal.badge')} ·{' '}
            <span className="dir-ltr">FRC {client.defaultFrcMinPpm}–{client.defaultFrcMaxPpm} ppm</span>
          </div>
          <h2 className="text-2xl font-semibold text-slate-50">{client.clientName}</h2>
          <p className="text-xs text-slate-400">
            Zero-knowledge client workspace — all deliveries appear under <strong>Vendor Fleet</strong> with no subcontractor or margin exposure.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setShowAddBenUser((v) => !v)}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white rounded-md whitespace-nowrap"
            style={{ backgroundColor: 'var(--brand-primary)' }}
          >
            <UserPlus className="w-4 h-4" aria-hidden="true" />
            {t('invites.title')}
          </button>
        </div>
      </div>

      {feedback && (
        <div
          role="status"
          className={`rounded-lg border px-4 py-3 text-xs flex items-start gap-2 ${
            feedback.kind === 'ok'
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

      {/* KPI Row */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="rounded-lg border border-slate-800 bg-[#0F172A] p-4 space-y-1">
          <div className="text-xs text-slate-400 flex items-center gap-1.5">
            <Building2 className="w-4 h-4 text-sky-400" aria-hidden="true" /> Beneficiaries
          </div>
          <div className="text-2xl font-semibold text-slate-50 tabular-nums">{myFacilities.length}</div>
          <div className="text-[11px] text-slate-500">{myBeneficiaryLogins.length} portal user(s) active</div>
        </div>
        <div className="rounded-lg border border-slate-800 bg-[#0F172A] p-4 space-y-1">
          <div className="text-xs text-slate-400 flex items-center gap-1.5">
            <FlaskConical className="w-4 h-4 text-amber-400" aria-hidden="true" /> Pending Lab Reviews
          </div>
          <div className="text-2xl font-semibold text-slate-50 tabular-nums">{pendingTests.length}</div>
          <div className="text-[11px] text-slate-500">{myTests.length} total certificates</div>
        </div>
        <div className="rounded-lg border border-slate-800 bg-[#0F172A] p-4 space-y-1">
          <div className="text-xs text-slate-400 flex items-center gap-1.5">
            <CheckCircle2 className="w-4 h-4 text-emerald-400" aria-hidden="true" /> Verified Receipts
          </div>
          <div className="text-2xl font-semibold text-slate-50 tabular-nums">
            {confirmedTrips.length} / {myTrips.length}
          </div>
          <div className="text-[11px] text-slate-500">Confirmed by facility focal points</div>
        </div>
        <div className="rounded-lg border border-slate-800 bg-[#0F172A] p-4 space-y-1">
          <div className="text-xs text-slate-400 flex items-center gap-1.5">
            <Banknote className="w-4 h-4 text-emerald-400" aria-hidden="true" /> Billed Settlements
          </div>
          <div className="text-2xl font-semibold text-slate-50 tabular-nums">
            ${totalArUsd.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
          </div>
          <div className="text-[11px] text-slate-500">{myContracts.length} active contract(s)</div>
        </div>
      </div>

      {/* Beneficiary Provisioning Panel */}
      {showAddBenUser && (
        <section className="rounded-lg border border-slate-700 bg-[#0F172A] p-5 space-y-4">
          <div className="flex items-center justify-between text-start">
            <div>
              <h3 className="text-sm font-semibold text-slate-100">
                {t('clientPortal.provisionBeneficiaryTitle')}
              </h3>
              <p className="text-xs text-slate-400">
                {t('clientPortal.provisionBeneficiarySubtitle', { code: client.clientCode })}
              </p>
            </div>
          </div>
          {myFacilities.length === 0 ? (
            <p className="text-xs text-amber-200 bg-amber-950/40 border border-amber-800/70 rounded px-3 py-2 text-start">
              {t('clientPortal.noFacilitiesHint')}
            </p>
          ) : (
            <form onSubmit={handleProvisionBeneficiary} className="grid grid-cols-1 sm:grid-cols-4 gap-3 text-xs">
              <select
                value={benFacilityId || String(myFacilities[0]?.id ?? '')}
                onChange={(e) => setBenFacilityId(e.target.value)}
                className="px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
              >
                {myFacilities.map((f) => (
                  <option key={f.id} value={f.id}>
                    {f.facilityCode ? `${f.facilityCode} — ` : ''}{f.name}
                  </option>
                ))}
              </select>
              <input
                required
                placeholder={t('users.field.fullNamePlaceholder')}
                value={benFullName}
                onChange={(e) => setBenFullName(e.target.value)}
                className="px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
              />
              <input
                type="email"
                dir="ltr"
                required
                placeholder={t('users.field.emailPlaceholder')}
                value={benEmail}
                onChange={(e) => setBenEmail(e.target.value)}
                className="px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100 text-start"
              />
              <button
                type="submit"
                disabled={isWriteBlocked}
                className="py-2 px-4 rounded font-medium text-white inline-flex items-center justify-center gap-1.5 disabled:opacity-50"
                style={{ backgroundColor: 'var(--brand-primary)' }}
              >
                <Plus className="w-3.5 h-3.5" aria-hidden="true" />
                {t('clientPortal.createLoginBtn')}
              </button>
            </form>
          )}

          {issuedTempPassword && (
            <div className="rounded-md border border-emerald-700/70 bg-emerald-950/40 p-3 space-y-1.5 text-xs text-start">
              <div className="font-semibold text-emerald-200">{t('users.tempPasswordBannerTitle')}</div>
              <p className="text-emerald-300/90">
                {t('users.tempPasswordBannerDesc', { email: issuedTempPassword.email })}
              </p>
              <code className="inline-block px-2.5 py-1 rounded bg-slate-950 border border-emerald-800/70 font-mono text-emerald-200 dir-ltr">
                {issuedTempPassword.password}
              </code>
            </div>
          )}

          <div className="divide-y divide-slate-800/80 text-xs">
            {myBeneficiaryLogins.map((u) => {
              const fac = myFacilities.find((f) => f.id === u.beneficiaryId);
              return (
                <div key={u.id} className="py-2 flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <span className="font-medium text-slate-100">{u.fullName}</span>{' '}
                    <span className="font-mono text-slate-400 dir-ltr">({u.email})</span>
                  </div>
                  <div className="text-slate-400">
                    {fac?.name ?? `#${u.beneficiaryId}`} ·{' '}
                    <span className={u.isActive ? 'text-emerald-300' : 'text-amber-300'}>
                      {u.isActive ? t('users.status.active') : t('users.status.suspended')}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      )}

      {/* Water Quality Lab Approval Queue */}
      <section className="rounded-lg border border-slate-800 bg-[#0F172A] overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-800 flex items-center justify-between">
          <div>
            <h3 className="text-sm font-semibold text-slate-100">Water Lab Test Approval Queue</h3>
            <p className="text-xs text-slate-400">
              Source owner identities and wellhead costs are masked. Approve passing certificates to unlock dispatch.
            </p>
          </div>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="bg-slate-900/70 text-slate-400 border-b border-slate-800">
              <tr>
                <th className="py-2.5 px-4 font-medium whitespace-nowrap">Source Code</th>
                <th className="py-2.5 px-4 font-medium whitespace-nowrap">Certificate</th>
                <th className="py-2.5 px-4 font-medium whitespace-nowrap">pH</th>
                <th className="py-2.5 px-4 font-medium whitespace-nowrap">Turbidity</th>
                <th className="py-2.5 px-4 font-medium whitespace-nowrap">FRC</th>
                <th className="py-2.5 px-4 font-medium whitespace-nowrap">Coliform</th>
                <th className="py-2.5 px-4 font-medium whitespace-nowrap">Status</th>
                <th className="py-2.5 px-4 font-medium text-right whitespace-nowrap">Decision</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/80">
              {myTests.map((t) => {
                const src = mySources.find((s) => s.id === t.sourceId);
                const bounds = checkWaterQualityTestBounds({
                  ph: t.ph,
                  turbidityNtu: t.turbidityNtu,
                  frcMgL: t.frcMgL,
                  fecalColiformCfu: t.fecalColiformCfu,
                });
                return (
                  <tr key={t.id} className="hover:bg-slate-800/30">
                    <td className="py-2.5 px-4 font-mono text-slate-200 whitespace-nowrap">
                      {src?.code ?? t.sourceId}
                    </td>
                    <td className="py-2.5 px-4 whitespace-nowrap">
                      <div className="font-mono text-slate-100">{t.certificateRef}</div>
                      <div className="text-[11px] text-slate-500">{t.labName}</div>
                    </td>
                    <td className="py-2.5 px-4 tabular-nums text-slate-200">{t.ph}</td>
                    <td className="py-2.5 px-4 tabular-nums text-slate-200">{t.turbidityNtu} NTU</td>
                    <td className="py-2.5 px-4 tabular-nums text-slate-200">{t.frcMgL}</td>
                    <td className="py-2.5 px-4 tabular-nums text-slate-200">{t.fecalColiformCfu}</td>
                    <td className="py-2.5 px-4 whitespace-nowrap">
                      <span
                        className={`px-2 py-0.5 rounded text-[10px] border uppercase ${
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
                    <td className="py-2.5 px-4 text-right whitespace-nowrap">
                      {t.clientApprovalStatus === 'pending' ? (
                        <div className="inline-flex items-center gap-1.5">
                          <button
                            type="button"
                            disabled={isWriteBlocked || !bounds.allowed}
                            title={!bounds.allowed ? bounds.reasons.join(' ') : 'Approve certificate'}
                            onClick={() => {
                              const res = onReviewLabTest({ testId: t.id ?? '', decision: 'approved' });
                              setFeedback(
                                res.ok
                                  ? { kind: 'ok', text: `Approved certificate ${t.certificateRef}.` }
                                  : { kind: 'err', text: res.error ?? 'Approval failed.' },
                              );
                            }}
                            className="px-2.5 py-1 rounded bg-emerald-700 hover:bg-emerald-600 text-white text-[11px] disabled:opacity-40 inline-flex items-center gap-1"
                          >
                            <CheckCircle2 className="w-3 h-3" aria-hidden="true" /> Approve
                          </button>
                          <button
                            type="button"
                            disabled={isWriteBlocked}
                            onClick={() => {
                              const res = onReviewLabTest({ testId: t.id ?? '', decision: 'rejected' });
                              setFeedback(
                                res.ok
                                  ? { kind: 'ok', text: `Rejected certificate ${t.certificateRef}.` }
                                  : { kind: 'err', text: res.error ?? 'Rejection failed.' },
                              );
                            }}
                            className="px-2.5 py-1 rounded border border-red-800 text-red-200 hover:bg-red-950/60 text-[11px] disabled:opacity-40 inline-flex items-center gap-1"
                          >
                            <XCircle className="w-3 h-3" aria-hidden="true" /> Reject
                          </button>
                        </div>
                      ) : (
                        <span className="text-[11px] text-slate-500">Reviewed</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>

      {/* Delivery Confirmations & Client Green Light */}
      <section className="rounded-lg border border-slate-800 bg-[#0F172A] overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-800">
          <h3 className="text-sm font-semibold text-slate-100">
            Delivery Confirmations &amp; Invoice Green Light
          </h3>
          <p className="text-xs text-slate-400">
            Client waybill view — carrier anonymized to <strong>Vendor Fleet</strong>.
          </p>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="bg-slate-900/70 text-slate-400 border-b border-slate-800">
              <tr>
                <th className="py-2.5 px-4 font-medium whitespace-nowrap">Client Waybill</th>
                <th className="py-2.5 px-4 font-medium whitespace-nowrap">Beneficiary</th>
                <th className="py-2.5 px-4 font-medium whitespace-nowrap">Carrier</th>
                <th className="py-2.5 px-4 font-medium whitespace-nowrap">Received (L)</th>
                <th className="py-2.5 px-4 font-medium whitespace-nowrap">FRC</th>
                <th className="py-2.5 px-4 font-medium whitespace-nowrap">Receipt</th>
                <th className="py-2.5 px-4 font-medium text-right whitespace-nowrap">Green Light</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/80">
              {myTrips.map((t) => (
                <tr key={t.id} className="hover:bg-slate-800/30">
                  <td className="py-2.5 px-4 font-mono text-slate-100 whitespace-nowrap">
                    {t.clientWaybillRef ?? t.id}
                  </td>
                  <td className="py-2.5 px-4 text-slate-200 whitespace-nowrap">{t.beneficiaryName}</td>
                  <td className="py-2.5 px-4 text-slate-400 whitespace-nowrap">{t.carrierLabel}</td>
                  <td className="py-2.5 px-4 tabular-nums text-slate-100 whitespace-nowrap">
                    {t.volumeReceivedL ? `${t.volumeReceivedL.toLocaleString()} L` : '—'}
                  </td>
                  <td className="py-2.5 px-4 tabular-nums text-slate-200 whitespace-nowrap">
                    {t.deliveryFrcMgL !== undefined ? `${t.deliveryFrcMgL} mg/L` : '—'}
                  </td>
                  <td className="py-2.5 px-4 whitespace-nowrap">
                    <span
                      className={`px-2 py-0.5 rounded text-[10px] border capitalize ${
                        t.beneficiaryStatus === 'confirmed'
                          ? 'bg-emerald-950/60 text-emerald-300 border-emerald-800/70'
                          : t.beneficiaryStatus === 'rejected'
                            ? 'bg-red-950/60 text-red-300 border-red-800/70'
                            : 'bg-slate-800 text-slate-300 border-slate-700'
                      }`}
                    >
                      {t.beneficiaryStatus}
                    </span>
                  </td>
                  <td className="py-2.5 px-4 text-right whitespace-nowrap">
                    {t.clientInvoiceGreenLight === 'green_lit' ||
                    t.clientInvoiceGreenLight === 'invoiced' ||
                    t.clientInvoiceGreenLight === 'paid' ? (
                      <span className="px-2 py-0.5 rounded bg-emerald-950/60 text-emerald-300 border border-emerald-800/70 text-[10px] uppercase">
                        {t.clientInvoiceGreenLight.replace(/_/g, ' ')}
                      </span>
                    ) : t.beneficiaryStatus === 'confirmed' ? (
                      <button
                        type="button"
                        disabled={isWriteBlocked}
                        onClick={() => {
                          const res = onToggleGreenLight(t.id);
                          setFeedback(
                            res.ok
                              ? { kind: 'ok', text: `Green-lit ${t.clientWaybillRef ?? t.id} for invoicing.` }
                              : { kind: 'err', text: res.error ?? 'Could not green-light trip.' },
                          );
                        }}
                        className="px-2.5 py-1 rounded text-white text-[11px]"
                        style={{ backgroundColor: 'var(--brand-secondary)' }}
                      >
                        Issue Green Light
                      </button>
                    ) : (
                      <span className="text-[11px] text-slate-500">Locked</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {/* Monthly Plans + Contracts + Vendor AR Bank Account */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        <section className="lg:col-span-7 rounded-lg border border-slate-800 bg-[#0F172A] p-5 space-y-3">
          <h3 className="text-sm font-semibold text-slate-100">Monthly Delivery Plans &amp; Contracts</h3>
          <div className="divide-y divide-slate-800/80 text-xs">
            {myPlans.map((p) => {
              const fac = myFacilities.find((f) => f.id === p.beneficiaryId);
              const ctr = myContracts.find((c) => c.contractId === p.contractId);
              return (
                <div key={p.id} className="py-2.5 flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <div className="font-medium text-slate-100">{fac?.name ?? `Facility #${p.beneficiaryId}`}</div>
                    <div className="text-[11px] text-slate-500 font-mono">
                      {p.monthYyyyMm} · {ctr?.contractRef ?? p.contractId}
                    </div>
                  </div>
                  <div className="flex items-center gap-3">
                    <span className="tabular-nums text-slate-200">{p.targetLiters.toLocaleString()} L target</span>
                    <span className="px-2 py-0.5 rounded bg-slate-800 text-slate-300 text-[10px] capitalize">
                      {p.status.replace(/_/g, ' ')}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        </section>

        <section className="lg:col-span-5 rounded-lg border border-slate-800 bg-[#0F172A] p-5 space-y-3">
          <h3 className="text-sm font-semibold text-slate-100">Prime Vendor Remittance Details</h3>
          {vendorBankAccounts.map((acct) => (
            <div key={acct.id} className="rounded-md border border-slate-800 bg-[#0B1120] p-4 space-y-1 text-xs">
              <div className="font-semibold text-slate-100">{acct.bankName}</div>
              <div className="text-slate-300">{acct.accountName}</div>
              <div className="font-mono text-slate-400">
                {acct.accountNumber} · {acct.ibanOrSwift ?? 'N/A'} · {acct.currency}
              </div>
            </div>
          ))}
        </section>
      </div>

      {myFacilities.length === 0 && myTrips.length === 0 && (
        <div className="rounded-lg border border-sky-900/60 bg-sky-950/25 p-4 text-xs text-start space-y-1">
          <div className="font-semibold text-sky-200">{t('portalEmpty.clientTitle')}</div>
          <p className="text-slate-300">{t('portalEmpty.clientBody')}</p>
        </div>
      )}

      {/* Scoped Read-Only Statement of Account (Debit / Credit) */}
      <PartnerStatementCard
        partyType="client"
        partyId={client.clientId}
        partyName={client.clientName}
      />

      {/* Scoped Hidden Beneficiary Receipt Links (Client may only invite own beneficiaries) */}
      {workspace && client && onCreateInvite && onRevokeInvite && (
        <PortalInvitesManager
          workspace={workspace}
          actorRole="client_portal"
          boundClientId={client.clientId}
          invites={portalInvites}
          isWriteBlocked={isWriteBlocked}
          onCreateInvite={onCreateInvite}
          onRevokeInvite={onRevokeInvite}
          onResendInvite={onResendInvite}
          onOpenPreviewInvite={onOpenPreviewInvite}
        />
      )}

      <PortalAccountPanel
        session={session}
        activeRole="client_portal"
        orgName={client.clientName}
        isWriteBlocked={isWriteBlocked}
        onSessionPatched={onSessionPatched}
        compact
      />
    </div>
  );
}
