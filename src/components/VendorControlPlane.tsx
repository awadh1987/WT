import { FormEvent, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Banknote,
  Building2,
  CheckCircle2,
  Droplets,
  FileSpreadsheet,
  FlaskConical,
  Plus,
  ShieldAlert,
  ShieldCheck,
  Truck,
  UserPlus,
  Users,
} from 'lucide-react';
import {
  AccessAuditLog,
  BankAccount,
  CapaIncident,
  DispatchTrip,
  PortalInviteLink,
  SettlementLedgerEntry,
  TenantUser,
  TenantWorkspaceData,
  WtsPortalRole,
} from '../types/erp';
import {
  WTS_PORTAL_ROLES,
  WTS_ROLE_LABELS,
  checkSourceApprovalGate,
  checkTankerReadinessGate,
  getBackupFleetStats,
  projectUserSafe,
} from '../utils/wtsFivePortal';
import { CreateInviteFormPayload, PortalInvitesManager } from './PortalInvitesManager';
import { MediaControlPanel } from './MediaControlPanel';
import { MediaAsset } from '../utils/mediaAndSlides';
import { useI18n } from '../i18n/I18nContext';
import { useAsyncLock } from '../hooks/useAsyncLock';
import { ActionButton } from './ActionButton';

type ControlTab =
  | 'pipeline'
  | 'users'
  | 'invites'
  | 'media'
  | 'sources'
  | 'dispatch'
  | 'capa'
  | 'settlements'
  | 'audit';

import { WorkbookAdapterProfile } from '../utils/excelAdapters';

interface VendorControlPlaneProps {
  workspace: TenantWorkspaceData;
  isWriteBlocked: boolean;
  onOpenExcelAdapter?: (profile: WorkbookAdapterProfile) => void;
  onCreateUser: (payload: {
    role: WtsPortalRole;
    fullName: string;
    email: string;
    orgName: string;
    clientId?: string;
    subcontractorId?: string;
    sourceId?: string;
    beneficiaryId?: number;
  }) => { ok: boolean; error?: string } | Promise<{ ok: boolean; error?: string }>;
  onToggleUserActive: (userId: string) => void | Promise<void>;
  onDispatchTrip: (payload: {
    clientId: string;
    contractId: string;
    beneficiaryId: number;
    sourceId: string;
    subcontractorId: string;
    tankerId: string;
    driverName: string;
    volumeLoadedL: number;
  }) => { ok: boolean; error?: string } | Promise<{ ok: boolean; error?: string }>;
  onCloseCapa: (capaId: string) => void | Promise<void>;
  onReactivateSource: (sourceId: string) => void | Promise<void>;
  onSettleEntry: (entryId: string, action: 'mark_client_paid' | 'mark_sub_paid') => void | Promise<void>;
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
  mediaAssets?: MediaAsset[];
  onChangeMediaAssets?: (next: MediaAsset[]) => void;
  onMediaAudit?: (action: string, resourceId: string, outcome: 'allowed' | 'denied', reason: string) => void;
}

export function VendorControlPlane({
  workspace,
  isWriteBlocked,
  onOpenExcelAdapter,
  onCreateUser,
  onToggleUserActive,
  onDispatchTrip,
  onCloseCapa,
  onReactivateSource,
  onSettleEntry,
  onCreateInvite,
  onRevokeInvite,
  onResendInvite,
  onOpenPreviewInvite,
  mediaAssets = [],
  onChangeMediaAssets,
  onMediaAudit,
}: VendorControlPlaneProps) {
  const { t } = useI18n();
  const { isLocked, runLocked } = useAsyncLock();
  const [tab, setTab] = useState<ControlTab>('pipeline');
  const [feedback, setFeedback] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  // Create user form state
  const [newRole, setNewRole] = useState<WtsPortalRole>('client_portal');
  const [newFullName, setNewFullName] = useState('');
  const [newEmail, setNewEmail] = useState('');
  const [newOrgName, setNewOrgName] = useState('');
  const [newScopeId, setNewScopeId] = useState('');

  // Quick Dispatch state
  const sources = workspace.waterSources ?? [];
  const qualityTests = workspace.waterQualityTests ?? [];
  const tankers = workspace.fleetTankers ?? [];
  const trips = workspace.dispatchTrips ?? [];
  const capas = workspace.capaIncidents ?? [];
  const users = (workspace.users ?? []).map(projectUserSafe);
  const bankAccounts = workspace.bankAccounts ?? [];
  const settlements = workspace.settlementLedger ?? [];
  const auditLogs = workspace.accessAuditLogs ?? [];
  const portalInvites = workspace.portalInvites ?? [];

  const [dispClientId, setDispClientId] = useState(workspace.clients[0]?.clientId ?? '');
  const [dispFacilityId, setDispFacilityId] = useState(String(workspace.facilities[0]?.id ?? ''));
  const [dispSourceId, setDispSourceId] = useState(sources[0]?.id ?? '');
  const [dispTankerId, setDispTankerId] = useState(tankers[0]?.id ?? '');
  const [dispDriverName, setDispDriverName] = useState('');
  const [dispVolumeL, setDispVolumeL] = useState('15000');

  const fleetStats = useMemo(() => getBackupFleetStats(tankers), [tankers]);
  const openCapas = capas.filter((c) => c.status !== 'closed');
  const approvedSources = sources.filter((s) => s.approvalStatus === 'approved');
  const greenLitTrips = trips.filter(
    (t) =>
      t.clientInvoiceGreenLight === 'green_lit' ||
      t.clientInvoiceGreenLight === 'invoiced' ||
      t.clientInvoiceGreenLight === 'paid',
  );
  const totalMarginUsd = settlements.reduce((sum, s) => sum + s.grossMarginUsd, 0);
  const totalArUsd = settlements.reduce((sum, s) => sum + s.clientAmountUsd, 0);
  const totalApUsd = settlements.reduce((sum, s) => sum + s.subcontractorAmountUsd, 0);
  const deniedAuditCount = auditLogs.filter((a) => a.outcome === 'denied').length;

  async function handleUserSubmit(e: FormEvent) {
    e.preventDefault();
    await runLocked('provision-login', async () => {
      setFeedback(null);
      if (isWriteBlocked) {
        setFeedback({ kind: 'err', text: 'Write actions are blocked while subscription is suspended.' });
        return;
      }
      const res = await Promise.resolve(
        onCreateUser({
          role: newRole,
          fullName: newFullName.trim(),
          email: newEmail.trim().toLowerCase(),
          orgName: newOrgName.trim() || workspace.branding.displayName,
          clientId:
            newRole === 'client_portal' || newRole === 'beneficiary_portal'
              ? newScopeId || workspace.clients[0]?.clientId
              : undefined,
          subcontractorId:
            newRole === 'subcontractor_portal'
              ? newScopeId || workspace.subcontractors[0]?.subcontractorId
              : undefined,
          sourceId: newRole === 'water_source_portal' ? newScopeId || sources[0]?.id : undefined,
          beneficiaryId:
            newRole === 'beneficiary_portal' ? workspace.facilities[0]?.id : undefined,
        }),
      );
      if (res.ok) {
        setNewFullName('');
        setNewEmail('');
        setNewOrgName('');
        setFeedback({ kind: 'ok', text: `Created ${WTS_ROLE_LABELS[newRole].label} login.` });
      } else {
        setFeedback({ kind: 'err', text: res.error ?? 'Could not create user.' });
      }
    });
  }

  async function handleDispatchSubmit(e: FormEvent) {
    e.preventDefault();
    await runLocked('dispatch-trip', async () => {
      setFeedback(null);
      if (isWriteBlocked) {
        setFeedback({ kind: 'err', text: 'Write actions are blocked while subscription is suspended.' });
        return;
      }
      const src = sources.find((s) => s.id === dispSourceId);
      const tnk = tankers.find((k) => k.id === dispTankerId);
      const fac = workspace.facilities.find((f) => f.id === Number(dispFacilityId));
      const ctr = workspace.contracts.find((c) => c.clientId === dispClientId);

      const srcGate = checkSourceApprovalGate(src, qualityTests, dispClientId);
      if (!srcGate.allowed) {
        setFeedback({ kind: 'err', text: `Compliance Gate Blocked: ${srcGate.reasons.join(' ')}` });
        return;
      }
      const tnkGate = checkTankerReadinessGate(tnk);
      if (!tnkGate.allowed) {
        setFeedback({ kind: 'err', text: `F-01 Gate Blocked: ${tnkGate.reasons.join(' ')}` });
        return;
      }
      if (!fac || !tnk) {
        setFeedback({ kind: 'err', text: 'Select a valid beneficiary facility and tanker.' });
        return;
      }

      const res = await Promise.resolve(
        onDispatchTrip({
          clientId: dispClientId,
          contractId: ctr?.contractId ?? '',
          beneficiaryId: fac.id,
          sourceId: dispSourceId,
          subcontractorId: tnk.subcontractorId,
          tankerId: tnk.id,
          driverName: dispDriverName.trim() || 'Assigned Driver',
          volumeLoadedL: Number(dispVolumeL),
        }),
      );
      if (res.ok) {
        setDispDriverName('');
        setFeedback({ kind: 'ok', text: 'Trip dispatched with zero-knowledge dual waybill refs.' });
      } else {
        setFeedback({ kind: 'err', text: res.error ?? 'Dispatch failed.' });
      }
    });
  }

  const pipelineStages = [
    { label: 'Client LTAs', count: workspace.contracts.length, sub: `${workspace.clients.length} clients`, icon: Building2 },
    { label: 'Approved Sources', count: approvedSources.length, sub: `of ${sources.length} wells`, icon: Droplets },
    { label: 'Ready Tankers', count: fleetStats.total - fleetStats.expiredF01, sub: `${fleetStats.backupRatioPct}% backup`, icon: Truck },
    { label: 'Active Dispatches', count: trips.length, sub: `${trips.filter((t) => t.beneficiaryStatus === 'pending').length} pending`, icon: FlaskConical },
    { label: 'Green-Lit AR', count: greenLitTrips.length, sub: `$${totalArUsd.toFixed(0)}`, icon: CheckCircle2 },
    { label: 'Bank Settlements', count: settlements.length, sub: `Margin $${totalMarginUsd.toFixed(0)}`, icon: Banknote },
  ];

  const tabs: { id: ControlTab; label: string }[] = [
    { id: 'pipeline', label: t('vcp.tab.pipeline') },
    { id: 'users', label: `${t('vcp.tab.users')} (${users.length})` },
    { id: 'invites', label: `${t('vcp.tab.invites')} (${portalInvites.length})` },
    { id: 'media', label: `${t('vcp.tab.media')} (${mediaAssets.length})` },
    { id: 'sources', label: `${t('vcp.tab.sources')} (${sources.length})` },
    { id: 'dispatch', label: `${t('vcp.tab.dispatch')} (${trips.length})` },
    { id: 'capa', label: `${t('vcp.tab.capa')} (${openCapas.length})` },
    { id: 'settlements', label: `${t('vcp.tab.settlements')} (${settlements.length})` },
    { id: 'audit', label: `${t('vcp.tab.audit')} (${auditLogs.length})` },
  ];

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="text-start">
          <div className="text-xs text-slate-400">
            {t('role.vendor_admin')} · <span className="font-mono dir-ltr">{workspace.info.subdomain}</span>
          </div>
          <h2 className="text-2xl font-semibold text-slate-50">
            {workspace.branding.displayName} — {t('vcp.title')}
          </h2>
          <p className="text-xs text-slate-400">
            {t('vcp.subtitle')}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {onOpenExcelAdapter && (
            <button
              type="button"
              onClick={() => onOpenExcelAdapter('client_budget_v9_2')}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md border border-slate-700 bg-[#0F172A] hover:border-slate-500 text-xs text-slate-200 whitespace-nowrap"
            >
              <FileSpreadsheet className="w-3.5 h-3.5" aria-hidden="true" />
              Excel Adapters (v9_2 / v1_2)
            </button>
          )}
          {openCapas.length > 0 && (
            <button
              type="button"
              onClick={() => setTab('capa')}
              className="inline-flex items-center gap-2 px-3 py-1.5 rounded-md border border-red-800/80 bg-red-950/50 text-xs text-red-200 whitespace-nowrap"
            >
              <ShieldAlert className="w-4 h-4" aria-hidden="true" />
              {openCapas.length} Open CAPA (48h SLA)
            </button>
          )}
        </div>
      </div>

      {/* Sub-navigation Tabs */}
      <div className="flex flex-wrap gap-1.5 border-b border-slate-800 pb-3" role="tablist">
        {tabs.map((item) => (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={tab === item.id}
            onClick={() => setTab(item.id)}
            className={`px-3 py-1.5 rounded-md text-xs font-medium whitespace-nowrap transition-colors ${
              tab === item.id
                ? 'text-white'
                : 'text-slate-400 hover:text-slate-100 bg-[#0F172A] border border-slate-800'
            }`}
            style={tab === item.id ? { backgroundColor: 'var(--brand-primary)' } : undefined}
          >
            {item.label}
          </button>
        ))}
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

      {/* TAB: Pipeline & Overview */}
      {tab === 'pipeline' && (
        <div className="space-y-6">
          <div className="grid grid-cols-2 lg:grid-cols-6 gap-3">
            {pipelineStages.map((stage, idx) => {
              const Icon = stage.icon;
              return (
                <div
                  key={stage.label}
                  className="relative rounded-lg border border-slate-800 bg-[#0F172A] p-4 space-y-2"
                >
                  <div className="flex items-center justify-between text-slate-400">
                    <Icon className="w-4 h-4 text-sky-400" aria-hidden="true" />
                    {idx < pipelineStages.length - 1 && (
                      <ArrowRight className="w-3.5 h-3.5 text-slate-600 hidden lg:block rtl:rotate-180" aria-hidden="true" />
                    )}
                  </div>
                  <div className="text-2xl font-semibold text-slate-50 tabular-nums">
                    {stage.count}
                  </div>
                  <div>
                    <div className="text-xs font-medium text-slate-200">{stage.label}</div>
                    <div className="text-[11px] text-slate-500">{stage.sub}</div>
                  </div>
                </div>
              );
            })}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <div className="rounded-lg border border-slate-800 bg-[#0F172A] p-5 space-y-1">
              <div className="text-xs text-slate-400">Prime Vendor Gross Margin</div>
              <div className="text-3xl font-semibold text-emerald-300 tabular-nums">
                ${totalMarginUsd.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
              </div>
              <div className="text-[11px] text-slate-500">
                AR ${totalArUsd.toFixed(2)} − AP ${totalApUsd.toFixed(2)}
              </div>
            </div>
            <div className="rounded-lg border border-slate-800 bg-[#0F172A] p-5 space-y-1">
              <div className="text-xs text-slate-400">Backup Fleet Compliance</div>
              <div className="text-3xl font-semibold text-slate-50 tabular-nums">
                {fleetStats.backupRatioPct}%
              </div>
              <div className="text-[11px] text-slate-500">
                {fleetStats.backup} backup of {fleetStats.total} tankers (Target ≥ 25%)
              </div>
            </div>
            <div className="rounded-lg border border-slate-800 bg-[#0F172A] p-5 space-y-1">
              <div className="text-xs text-slate-400">Firewall Denials Logged</div>
              <div className="text-3xl font-semibold text-amber-300 tabular-nums">
                {deniedAuditCount}
              </div>
              <div className="text-[11px] text-slate-500">
                Zero-knowledge IDOR attempts blocked in audit log
              </div>
            </div>
          </div>
        </div>
      )}

      {/* TAB: Users & RBAC */}
      {tab === 'users' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          <section className="lg:col-span-8 rounded-lg border border-slate-800 bg-[#0F172A] overflow-hidden">
            <div className="px-5 py-4 border-b border-slate-800 flex items-center gap-2">
              <Users className="w-4 h-4 text-sky-400" aria-hidden="true" />
              <h3 className="text-sm font-semibold text-slate-100">Scoped Portal Users</h3>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="bg-slate-900/70 text-slate-400 border-b border-slate-800">
                  <tr>
                    <th className="py-2.5 px-4 font-medium">User</th>
                    <th className="py-2.5 px-4 font-medium">Portal Role</th>
                    <th className="py-2.5 px-4 font-medium">Scope Binding</th>
                    <th className="py-2.5 px-4 font-medium text-right">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/80">
                  {users.map((u) => (
                    <tr key={u.id} className="hover:bg-slate-800/30">
                      <td className="py-2.5 px-4">
                        <div className="text-slate-100 font-medium">{u.fullName}</div>
                        <div className="font-mono text-[11px] text-slate-500">{u.email}</div>
                      </td>
                      <td className="py-2.5 px-4 text-slate-300 whitespace-nowrap">
                        {u.canonicalRole ? WTS_ROLE_LABELS[u.canonicalRole].shortLabel : u.role}
                      </td>
                      <td className="py-2.5 px-4 font-mono text-[11px] text-slate-400 whitespace-nowrap">
                        {u.clientId || u.subcontractorId || u.sourceId || u.vendorId || 'tenant'}
                        {u.beneficiaryId ? ` / site #${u.beneficiaryId}` : ''}
                      </td>
                      <td className="py-2.5 px-4 text-right whitespace-nowrap">
                        <button
                          type="button"
                          onClick={() => onToggleUserActive(u.id)}
                          className={`px-2 py-0.5 rounded text-[10px] border ${
                            u.isActive
                              ? 'bg-emerald-950/60 text-emerald-300 border-emerald-800/70'
                              : 'bg-slate-800 text-slate-400 border-slate-700'
                          }`}
                        >
                          {u.isActive ? 'Active' : 'Suspended'}
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          <section className="lg:col-span-4 rounded-lg border border-slate-800 bg-[#0F172A] p-5 space-y-4">
            <h3 className="text-sm font-semibold text-slate-100 flex items-center gap-2">
              <UserPlus className="w-4 h-4 text-sky-400" aria-hidden="true" />
              Create Portal User
            </h3>
            <form onSubmit={handleUserSubmit} className="space-y-3 text-xs">
              <select
                value={newRole}
                onChange={(e) => {
                  setNewRole(e.target.value as WtsPortalRole);
                  setNewScopeId('');
                }}
                className="w-full px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
              >
                {WTS_PORTAL_ROLES.map((r) => (
                  <option key={r} value={r}>
                    {WTS_ROLE_LABELS[r].label}
                  </option>
                ))}
              </select>
              <input
                required
                placeholder="Full Name"
                value={newFullName}
                onChange={(e) => setNewFullName(e.target.value)}
                className="w-full px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
              />
              <input
                type="email"
                required
                placeholder="user@company.com"
                value={newEmail}
                onChange={(e) => setNewEmail(e.target.value)}
                className="w-full px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
              />
              <input
                placeholder="Organization Name"
                value={newOrgName}
                onChange={(e) => setNewOrgName(e.target.value)}
                className="w-full px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
              />
              {newRole === 'client_portal' || newRole === 'beneficiary_portal' ? (
                <select
                  value={newScopeId}
                  onChange={(e) => setNewScopeId(e.target.value)}
                  className="w-full px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
                >
                  {workspace.clients.map((c) => (
                    <option key={c.clientId} value={c.clientId}>
                      {c.clientCode} — {c.clientName}
                    </option>
                  ))}
                </select>
              ) : newRole === 'subcontractor_portal' ? (
                <select
                  value={newScopeId}
                  onChange={(e) => setNewScopeId(e.target.value)}
                  className="w-full px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
                >
                  {workspace.subcontractors.map((s) => (
                    <option key={s.subcontractorId} value={s.subcontractorId}>
                      {s.vendorCode} — {s.vendorName}
                    </option>
                  ))}
                </select>
              ) : newRole === 'water_source_portal' ? (
                <select
                  value={newScopeId}
                  onChange={(e) => setNewScopeId(e.target.value)}
                  className="w-full px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
                >
                  {sources.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.code} — {s.name}
                    </option>
                  ))}
                </select>
              ) : null}
              <ActionButton
                type="submit"
                disabled={isWriteBlocked}
                loading={isLocked('provision-login')}
                loadingLabel="Provisioning..."
                className="w-full py-2.5 rounded font-medium text-white"
                style={{ backgroundColor: 'var(--brand-primary)' }}
              >
                Provision Login
              </ActionButton>
            </form>
          </section>
        </div>
      )}

      {/* TAB: Sources & Lab Tests */}
      {tab === 'sources' && (
        <section className="rounded-lg border border-slate-800 bg-[#0F172A] overflow-hidden">
          <div className="px-5 py-4 border-b border-slate-800">
            <h3 className="text-sm font-semibold text-slate-100">Water Sources &amp; Approval Status</h3>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-slate-900/70 text-slate-400 border-b border-slate-800">
                <tr>
                  <th className="py-2.5 px-4 font-medium">Source</th>
                  <th className="py-2.5 px-4 font-medium">Governorate</th>
                  <th className="py-2.5 px-4 font-medium">Permit</th>
                  <th className="py-2.5 px-4 font-medium">Capacity</th>
                  <th className="py-2.5 px-4 font-medium">Well Cost</th>
                  <th className="py-2.5 px-4 font-medium">Status</th>
                  <th className="py-2.5 px-4 font-medium text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/80">
                {sources.map((s) => (
                  <tr key={s.id} className="hover:bg-slate-800/30">
                    <td className="py-2.5 px-4">
                      <div className="font-medium text-slate-100">{s.name}</div>
                      <div className="font-mono text-[11px] text-slate-500">{s.code}</div>
                    </td>
                    <td className="py-2.5 px-4 text-slate-300">{s.governorate}</td>
                    <td className="py-2.5 px-4 font-mono text-slate-400">{s.authorityApprovalNo ?? '—'}</td>
                    <td className="py-2.5 px-4 tabular-nums text-slate-200">{s.dailyCapacityM3} m³/d</td>
                    <td className="py-2.5 px-4 tabular-nums text-slate-200">${s.costPerM3Usd.toFixed(2)}/m³</td>
                    <td className="py-2.5 px-4">
                      <span
                        className={`px-2 py-0.5 rounded text-[10px] border uppercase ${
                          s.approvalStatus === 'approved'
                            ? 'bg-emerald-950/60 text-emerald-300 border-emerald-800/70'
                            : s.approvalStatus === 'suspended'
                              ? 'bg-red-950/60 text-red-300 border-red-800/70'
                              : 'bg-amber-950/60 text-amber-300 border-amber-800/70'
                        }`}
                      >
                        {s.approvalStatus.replace(/_/g, ' ')}
                      </span>
                    </td>
                    <td className="py-2.5 px-4 text-right">
                      {s.approvalStatus === 'suspended' && (
                        <button
                          type="button"
                          onClick={() => onReactivateSource(s.id)}
                          className="px-2.5 py-1 rounded border border-slate-700 text-slate-200 hover:bg-slate-800 text-[11px]"
                        >
                          Request Retest
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {/* TAB: Dispatch & Fleet */}
      {tab === 'dispatch' && (
        <div className="space-y-6">
          <section className="rounded-lg border border-slate-800 bg-[#0F172A] p-5 space-y-4">
            <div>
              <h3 className="text-sm font-semibold text-slate-100">Create Compliant Dispatch Trip</h3>
              <p className="text-xs text-slate-400">
                Enforces client-approved Water Source + unexpired Lab Certificate + Tanker F-01 Pass Gate.
              </p>
            </div>
            <form onSubmit={handleDispatchSubmit} className="grid grid-cols-1 sm:grid-cols-3 lg:grid-cols-6 gap-3 text-xs">
              <select
                value={dispClientId}
                onChange={(e) => setDispClientId(e.target.value)}
                className="px-2.5 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
              >
                {workspace.clients.map((c) => (
                  <option key={c.clientId} value={c.clientId}>{c.clientCode}</option>
                ))}
              </select>
              <select
                value={dispFacilityId}
                onChange={(e) => setDispFacilityId(e.target.value)}
                className="px-2.5 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
              >
                {workspace.facilities.map((f) => (
                  <option key={f.id} value={f.id}>{f.facilityCode} — {f.name}</option>
                ))}
              </select>
              <select
                value={dispSourceId}
                onChange={(e) => setDispSourceId(e.target.value)}
                className="px-2.5 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
              >
                {sources.map((s) => (
                  <option key={s.id} value={s.id}>{s.code} ({s.approvalStatus})</option>
                ))}
              </select>
              <select
                value={dispTankerId}
                onChange={(e) => setDispTankerId(e.target.value)}
                className="px-2.5 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
              >
                {tankers.map((t) => (
                  <option key={t.id} value={t.id}>{t.plateNo} (F-01: {t.quarterlyF01Status})</option>
                ))}
              </select>
              <input
                placeholder="Driver Name"
                value={dispDriverName}
                onChange={(e) => setDispDriverName(e.target.value)}
                className="px-2.5 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
              />
              <ActionButton
                type="submit"
                disabled={isWriteBlocked}
                loading={isLocked('dispatch-trip')}
                loadingLabel="Dispatching..."
                className="py-2 px-3 rounded font-medium text-white"
                style={{ backgroundColor: 'var(--brand-primary)' }}
              >
                <Plus className="w-3.5 h-3.5" aria-hidden="true" /> Dispatch ({Number(dispVolumeL) / 1000}m³)
              </ActionButton>
            </form>
          </section>

          <section className="rounded-lg border border-slate-800 bg-[#0F172A] overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="bg-slate-900/70 text-slate-400 border-b border-slate-800">
                  <tr>
                    <th className="py-2.5 px-4 font-medium">Master Waybill</th>
                    <th className="py-2.5 px-4 font-medium">Client Ref</th>
                    <th className="py-2.5 px-4 font-medium">Sub Job</th>
                    <th className="py-2.5 px-4 font-medium">Source</th>
                    <th className="py-2.5 px-4 font-medium">Tanker</th>
                    <th className="py-2.5 px-4 font-medium">Status</th>
                    <th className="py-2.5 px-4 font-medium">AR / AP</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/80">
                  {trips.map((t: DispatchTrip) => (
                    <tr key={t.id} className="hover:bg-slate-800/30">
                      <td className="py-2.5 px-4 font-mono text-slate-100">{t.waybillNo}</td>
                      <td className="py-2.5 px-4 font-mono text-sky-300">{t.clientWaybillRef ?? '—'}</td>
                      <td className="py-2.5 px-4 font-mono text-amber-300">{t.subJobRef ?? '—'}</td>
                      <td className="py-2.5 px-4 text-slate-300">
                        {sources.find((s) => s.id === t.sourceId)?.code ?? t.sourceId}
                      </td>
                      <td className="py-2.5 px-4 font-mono text-slate-300">
                        {tankers.find((k) => k.id === t.tankerId)?.plateNo ?? t.tankerId}
                      </td>
                      <td className="py-2.5 px-4 text-slate-300">{t.status.replace(/_/g, ' ')}</td>
                      <td className="py-2.5 px-4 font-mono text-[11px] text-slate-400">
                        {t.clientInvoiceGreenLight ?? 'locked'} / {t.subcontractorPayoutStatus ?? 'pending'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        </div>
      )}

      {/* TAB: CAPA & Isolation Queue */}
      {tab === 'capa' && (
        <section className="rounded-lg border border-slate-800 bg-[#0F172A] overflow-hidden">
          <div className="px-5 py-4 border-b border-slate-800">
            <h3 className="text-sm font-semibold text-slate-100">CAPA &amp; Asset Isolation Queue (48h SLA)</h3>
          </div>
          <div className="divide-y divide-slate-800/80">
            {capas.length === 0 ? (
              <div className="p-8 text-center text-xs text-slate-500">No CAPA incidents logged.</div>
            ) : (
              capas.map((c: CapaIncident) => (
                <div key={c.id} className="p-4 flex flex-wrap items-center justify-between gap-4 text-xs">
                  <div className="space-y-1 max-w-2xl">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono text-slate-200">{c.id}</span>
                      <span className="px-2 py-0.5 rounded bg-red-950/60 text-red-300 border border-red-800/70 uppercase text-[10px]">
                        {c.severity} · {c.slaHours}h SLA
                      </span>
                      <span className="px-2 py-0.5 rounded bg-slate-800 text-slate-300 text-[10px] capitalize">
                        {c.incidentType.replace(/_/g, ' ')}
                      </span>
                      <span className="text-[11px] text-slate-400 uppercase">{c.status}</span>
                    </div>
                    <div className="text-slate-200">{c.rootCause}</div>
                    <div className="text-slate-500">{c.correctiveAction}</div>
                  </div>
                  {c.status !== 'closed' && (
                    <button
                      type="button"
                      onClick={() => onCloseCapa(c.id)}
                      className="px-3 py-1.5 rounded bg-emerald-700 hover:bg-emerald-600 text-white text-xs"
                    >
                      Close CAPA
                    </button>
                  )}
                </div>
              ))
            )}
          </div>
        </section>
      )}

      {/* TAB: AR/AP Ledger & Bank Accounts */}
      {tab === 'settlements' && (
        <div className="space-y-6">
          <section className="rounded-lg border border-slate-800 bg-[#0F172A] overflow-hidden">
            <div className="px-5 py-4 border-b border-slate-800">
              <h3 className="text-sm font-semibold text-slate-100">AR / AP Dual-Side Settlement Ledger</h3>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="bg-slate-900/70 text-slate-400 border-b border-slate-800">
                  <tr>
                    <th className="py-2.5 px-4 font-medium">Ref</th>
                    <th className="py-2.5 px-4 font-medium">Client AR</th>
                    <th className="py-2.5 px-4 font-medium">Sub AP</th>
                    <th className="py-2.5 px-4 font-medium">Gross Margin</th>
                    <th className="py-2.5 px-4 font-medium">Client Status</th>
                    <th className="py-2.5 px-4 font-medium">Sub Payout</th>
                    <th className="py-2.5 px-4 font-medium text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/80">
                  {settlements.map((s: SettlementLedgerEntry) => (
                    <tr key={s.id} className="hover:bg-slate-800/30">
                      <td className="py-2.5 px-4 font-mono text-slate-100">{s.referenceNo ?? s.id}</td>
                      <td className="py-2.5 px-4 tabular-nums text-sky-300">${s.clientAmountUsd.toFixed(2)}</td>
                      <td className="py-2.5 px-4 tabular-nums text-amber-300">${s.subcontractorAmountUsd.toFixed(2)}</td>
                      <td className="py-2.5 px-4 tabular-nums text-emerald-300 font-semibold">${s.grossMarginUsd.toFixed(2)}</td>
                      <td className="py-2.5 px-4 uppercase text-[10px] text-slate-300">{s.clientInvoiceGreenLight}</td>
                      <td className="py-2.5 px-4 uppercase text-[10px] text-slate-300">{s.subcontractorPayoutStatus}</td>
                      <td className="py-2.5 px-4 text-right whitespace-nowrap space-x-1.5">
                        {s.clientInvoiceGreenLight !== 'paid' && (
                          <button
                            type="button"
                            onClick={() => onSettleEntry(s.id, 'mark_client_paid')}
                            className="px-2 py-1 rounded border border-sky-700 text-sky-200 text-[10px]"
                          >
                            Mark AR Paid
                          </button>
                        )}
                        {s.subcontractorPayoutStatus !== 'paid' && (
                          <button
                            type="button"
                            onClick={() => onSettleEntry(s.id, 'mark_sub_paid')}
                            className="px-2 py-1 rounded border border-emerald-700 text-emerald-200 text-[10px]"
                          >
                            Mark AP Paid
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            {bankAccounts.map((b: BankAccount) => (
              <div key={b.id} className="rounded-lg border border-slate-800 bg-[#0F172A] p-4 space-y-1 text-xs">
                <div className="text-[10px] uppercase tracking-wide text-slate-500">{b.ownerType} account</div>
                <div className="font-semibold text-slate-100">{b.bankName}</div>
                <div className="text-slate-300">{b.accountName}</div>
                <div className="font-mono text-slate-400">{b.accountNumber} · {b.currency}</div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* TAB: Security Audit Log */}
      {tab === 'audit' && (
        <section className="rounded-lg border border-slate-800 bg-[#0F172A] overflow-hidden">
          <div className="px-5 py-4 border-b border-slate-800 flex items-center gap-2">
            <ShieldCheck className="w-4 h-4 text-emerald-400" aria-hidden="true" />
            <h3 className="text-sm font-semibold text-slate-100">Zero-Knowledge Access Audit Logs</h3>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-slate-900/70 text-slate-400 border-b border-slate-800">
                <tr>
                  <th className="py-2.5 px-4 font-medium">Timestamp</th>
                  <th className="py-2.5 px-4 font-medium">Role</th>
                  <th className="py-2.5 px-4 font-medium">Action</th>
                  <th className="py-2.5 px-4 font-medium">Resource</th>
                  <th className="py-2.5 px-4 font-medium">Outcome</th>
                  <th className="py-2.5 px-4 font-medium">Reason</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/80">
                {auditLogs.map((log: AccessAuditLog) => (
                  <tr key={log.id} className="hover:bg-slate-800/30">
                    <td className="py-2.5 px-4 font-mono text-[11px] text-slate-400 whitespace-nowrap">
                      {log.createdAt.slice(0, 16).replace('T', ' ')}
                    </td>
                    <td className="py-2.5 px-4 text-slate-300 whitespace-nowrap">{log.actorRole}</td>
                    <td className="py-2.5 px-4 font-mono text-slate-100 whitespace-nowrap">{log.action}</td>
                    <td className="py-2.5 px-4 font-mono text-[11px] text-slate-400 whitespace-nowrap">
                      {log.resourceType}:{log.resourceId ?? '—'}
                    </td>
                    <td className="py-2.5 px-4 whitespace-nowrap">
                      <span
                        className={`px-2 py-0.5 rounded text-[10px] border uppercase ${
                          log.outcome === 'allowed'
                            ? 'bg-emerald-950/60 text-emerald-300 border-emerald-800/70'
                            : 'bg-red-950/60 text-red-300 border-red-800/70'
                        }`}
                      >
                        {log.outcome}
                      </span>
                    </td>
                    <td className="py-2.5 px-4 text-slate-400">{log.reason ?? '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
      {/* TAB: Isolated Hidden Portal Invite Links */}
      {tab === 'invites' && onCreateInvite && onRevokeInvite && (
        <PortalInvitesManager
          workspace={workspace}
          actorRole="vendor_admin"
          invites={portalInvites}
          isWriteBlocked={isWriteBlocked}
          onCreateInvite={onCreateInvite}
          onRevokeInvite={onRevokeInvite}
          onResendInvite={onResendInvite}
          onOpenPreviewInvite={onOpenPreviewInvite}
        />
      )}
      {/* TAB: Scoped Vendor Media & Motion Slides */}
      {tab === 'media' && onChangeMediaAssets && (
        <MediaControlPanel
          scope="vendor"
          tenantSlug={workspace.info.slug ?? 'default'}
          actorRole="vendor_admin"
          assets={mediaAssets}
          onChangeAssets={onChangeMediaAssets}
          onAudit={onMediaAudit}
        />
      )}
    </div>
  );
}
