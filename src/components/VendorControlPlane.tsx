import { FormEvent, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Banknote,
  Building2,
  Check,
  CheckCircle2,
  Copy,
  Droplets,
  FileSpreadsheet,
  FlaskConical,
  History,
  KeyRound,
  Link2,
  LogOut,
  Pencil,
  Plus,
  ShieldAlert,
  ShieldCheck,
  ShieldOff,
  Truck,
  UserPlus,
  Users,
  X,
} from 'lucide-react';
import {
  AccessAuditLog,
  BankAccount,
  CapaIncident,
  DispatchTrip,
  PortalInviteLink,
  SettlementLedgerEntry,
  TenantUser,
  TenantUserStatus,
  TenantWorkspaceData,
  WtsPortalRole,
} from '../types/erp';
import {
  WTS_PORTAL_ROLES,
  checkSourceApprovalGate,
  checkTankerReadinessGate,
  getBackupFleetStats,
  projectUserSafe,
} from '../utils/wtsFivePortal';
import {
  resolveScopeOptionsForRole,
  resolveUserScopeLabel,
} from '../utils/userGovernance';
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
    password?: string;
    generateTempPassword?: boolean;
    mustChangePassword?: boolean;
    requireMfa?: boolean;
    clientId?: string;
    subcontractorId?: string;
    sourceId?: string;
    beneficiaryId?: number;
  }) =>
    | { ok: boolean; user?: TenantUser; temporaryPassword?: string; error?: string }
    | Promise<{ ok: boolean; user?: TenantUser; temporaryPassword?: string; error?: string }>;
  onToggleUserActive: (userId: string) => void | Promise<void>;
  onUpdateUserRoleScope?: (
    userId: string,
    payload: {
      fullName?: string;
      orgName?: string;
      role: WtsPortalRole;
      clientId?: string | null;
      subcontractorId?: string | null;
      sourceId?: string | null;
      beneficiaryId?: number | null;
      requireMfa?: boolean;
    },
  ) => Promise<{ ok: boolean; user?: TenantUser; error?: string }>;
  onUpdateUserStatus?: (
    userId: string,
    status: TenantUserStatus,
  ) => Promise<{ ok: boolean; user?: TenantUser; error?: string }>;
  onResetUserPassword?: (
    userId: string,
  ) => Promise<{ ok: boolean; temporaryPassword?: string; error?: string }>;
  onUpdateUserMfa?: (
    userId: string,
    action: 'require' | 'optional' | 'reset',
  ) => Promise<{ ok: boolean; user?: TenantUser; error?: string }>;
  onRevokeUserSessions?: (
    userId: string,
  ) => Promise<{ ok: boolean; sessionVersion?: number; error?: string }>;
  onFetchUserAuditLogs?: (
    userId: string,
  ) => Promise<{ ok: boolean; logs?: AccessAuditLog[]; error?: string }>;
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
  onUpdateUserRoleScope,
  onUpdateUserStatus,
  onResetUserPassword,
  onUpdateUserMfa,
  onRevokeUserSessions,
  onFetchUserAuditLogs,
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

  // Provisioning mode & direct user form state
  const [provisionMode, setProvisionMode] = useState<'direct' | 'invite'>('direct');
  const [newRole, setNewRole] = useState<WtsPortalRole>('client_portal');
  const [newFullName, setNewFullName] = useState('');
  const [newEmail, setNewEmail] = useState('');
  const [newOrgName, setNewOrgName] = useState('');
  const [newScopeId, setNewScopeId] = useState('');
  const [autoGenTempPw, setAutoGenTempPw] = useState(true);
  const [customTempPw, setCustomTempPw] = useState('');
  const [mustChangePw, setMustChangePw] = useState(true);
  const [newRequireMfa, setNewRequireMfa] = useState(false);
  const [issuedTempSecret, setIssuedTempSecret] = useState<{ email: string; password: string } | null>(null);
  const [copiedSecret, setCopiedSecret] = useState(false);

  // Edit Role/Scope modal state
  const [editingUser, setEditingUser] = useState<TenantUser | null>(null);
  const [editRole, setEditRole] = useState<WtsPortalRole>('client_portal');
  const [editFullName, setEditFullName] = useState('');
  const [editOrgName, setEditOrgName] = useState('');
  const [editScopeId, setEditScopeId] = useState('');
  const [editRequireMfa, setEditRequireMfa] = useState(false);

  // User Audit History modal state
  const [auditModalUser, setAuditModalUser] = useState<TenantUser | null>(null);
  const [userAuditLogs, setUserAuditLogs] = useState<AccessAuditLog[]>([]);
  const [userAuditLoading, setUserAuditLoading] = useState(false);

  // Quick Dispatch state
  const sources = workspace.waterSources ?? [];
  const qualityTests = workspace.waterQualityTests ?? [];
  const tankers = workspace.fleetTankers ?? [];
  const trips = workspace.dispatchTrips ?? [];
  const capas = workspace.capaIncidents ?? [];
  const users = (workspace.users ?? []).map((u) => ({
    ...u,
    ...projectUserSafe(u),
  }));
  const bankAccounts = workspace.bankAccounts ?? [];
  const settlements = workspace.settlementLedger ?? [];
  const auditLogs = workspace.accessAuditLogs ?? [];
  const portalInvites = workspace.portalInvites ?? [];

  const createScopeRes = useMemo(
    () => resolveScopeOptionsForRole(newRole, workspace),
    [newRole, workspace],
  );
  const editScopeRes = useMemo(
    () => resolveScopeOptionsForRole(editRole, workspace),
    [editRole, workspace],
  );

  useEffect(() => {
    if (!createScopeRes.required) {
      setNewScopeId('');
    } else if (!createScopeRes.options.some((o) => o.id === newScopeId)) {
      setNewScopeId(createScopeRes.options[0]?.id ?? '');
    }
  }, [createScopeRes, newScopeId]);

  useEffect(() => {
    if (!editingUser) return;
    if (!editScopeRes.required) {
      setEditScopeId('');
    } else if (!editScopeRes.options.some((o) => o.id === editScopeId)) {
      setEditScopeId(editScopeRes.options[0]?.id ?? '');
    }
  }, [editingUser, editScopeRes, editScopeId]);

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
      setIssuedTempSecret(null);
      if (isWriteBlocked) {
        setFeedback({ kind: 'err', text: t('users.feedback.writeBlocked') });
        return;
      }
      if (createScopeRes.required && !newScopeId) {
        setFeedback({
          kind: 'err',
          text: createScopeRes.emptyHintKey ? t(createScopeRes.emptyHintKey) : t('feedback.error'),
        });
        return;
      }
      const selectedOpt = createScopeRes.options.find((o) => o.id === newScopeId);
      const cleanEmail = newEmail.trim().toLowerCase();
      const res = await Promise.resolve(
        onCreateUser({
          role: newRole,
          fullName: newFullName.trim(),
          email: cleanEmail,
          orgName: newOrgName.trim() || workspace.branding.displayName,
          password: autoGenTempPw ? undefined : customTempPw,
          generateTempPassword: autoGenTempPw,
          mustChangePassword: mustChangePw,
          requireMfa: newRequireMfa,
          clientId:
            newRole === 'client_portal'
              ? newScopeId
              : newRole === 'beneficiary_portal'
                ? selectedOpt?.clientId
                : undefined,
          subcontractorId: newRole === 'subcontractor_portal' ? newScopeId : undefined,
          sourceId: newRole === 'water_source_portal' ? newScopeId : undefined,
          beneficiaryId: newRole === 'beneficiary_portal' ? Number(newScopeId) : undefined,
        }),
      );
      if (res.ok) {
        setNewFullName('');
        setNewEmail('');
        setNewOrgName('');
        setCustomTempPw('');
        if (res.temporaryPassword) {
          setIssuedTempSecret({ email: cleanEmail, password: res.temporaryPassword });
        }
        setFeedback({
          kind: 'ok',
          text: t('users.feedback.created', {
            role: t(`role.${newRole}`),
            email: cleanEmail,
          }),
        });
      } else {
        setFeedback({ kind: 'err', text: res.error ?? t('feedback.error') });
      }
    });
  }

  function openEditUserModal(u: TenantUser) {
    const role = (u.canonicalRole ?? u.role ?? 'client_portal') as WtsPortalRole;
    setEditingUser(u);
    setEditRole(role);
    setEditFullName(u.fullName);
    setEditOrgName(u.orgName);
    setEditRequireMfa(Boolean(u.requireMfa));
    if (role === 'client_portal') setEditScopeId(u.clientId ?? '');
    else if (role === 'subcontractor_portal') setEditScopeId(u.subcontractorId ?? '');
    else if (role === 'water_source_portal') setEditScopeId(u.sourceId ?? '');
    else if (role === 'beneficiary_portal') setEditScopeId(u.beneficiaryId ? String(u.beneficiaryId) : '');
    else setEditScopeId('');
  }

  async function handleSaveEditUser(e: FormEvent) {
    e.preventDefault();
    if (!editingUser || !onUpdateUserRoleScope) return;
    await runLocked(`edit-user:${editingUser.id}`, async () => {
      setFeedback(null);
      if (editScopeRes.required && !editScopeId) {
        setFeedback({
          kind: 'err',
          text: editScopeRes.emptyHintKey ? t(editScopeRes.emptyHintKey) : t('feedback.error'),
        });
        return;
      }
      const selectedOpt = editScopeRes.options.find((o) => o.id === editScopeId);
      const res = await onUpdateUserRoleScope(editingUser.id, {
        fullName: editFullName.trim(),
        orgName: editOrgName.trim(),
        role: editRole,
        clientId:
          editRole === 'client_portal'
            ? editScopeId
            : editRole === 'beneficiary_portal'
              ? (selectedOpt?.clientId ?? null)
              : null,
        subcontractorId: editRole === 'subcontractor_portal' ? editScopeId : null,
        sourceId: editRole === 'water_source_portal' ? editScopeId : null,
        beneficiaryId: editRole === 'beneficiary_portal' && editScopeId ? Number(editScopeId) : null,
        requireMfa: editRequireMfa,
      });
      if (res.ok) {
        setFeedback({
          kind: 'ok',
          text: t('users.feedback.updated', { email: editingUser.email }),
        });
        setEditingUser(null);
      } else {
        setFeedback({ kind: 'err', text: res.error ?? t('feedback.error') });
      }
    });
  }

  async function handleStatusAction(u: TenantUser, nextStatus: TenantUserStatus) {
    await runLocked(`status-user:${u.id}`, async () => {
      setFeedback(null);
      if (onUpdateUserStatus) {
        const res = await onUpdateUserStatus(u.id, nextStatus);
        setFeedback(
          res.ok
            ? { kind: 'ok', text: t('users.feedback.statusChanged', { status: t(`users.status.${nextStatus}`) }) }
            : { kind: 'err', text: res.error ?? t('feedback.error') },
        );
      } else {
        await Promise.resolve(onToggleUserActive(u.id));
      }
    });
  }

  async function handleResetPwAction(u: TenantUser) {
    if (!onResetUserPassword) return;
    await runLocked(`reset-pw:${u.id}`, async () => {
      setFeedback(null);
      const res = await onResetUserPassword(u.id);
      if (res.ok) {
        if (res.temporaryPassword) {
          setIssuedTempSecret({ email: u.email, password: res.temporaryPassword });
        }
        setFeedback({ kind: 'ok', text: t('users.feedback.passwordReset') });
      } else {
        setFeedback({ kind: 'err', text: res.error ?? t('feedback.error') });
      }
    });
  }

  async function handleMfaAction(u: TenantUser, action: 'require' | 'optional' | 'reset') {
    if (!onUpdateUserMfa) return;
    await runLocked(`mfa-user:${u.id}`, async () => {
      setFeedback(null);
      const res = await onUpdateUserMfa(u.id, action);
      setFeedback(
        res.ok
          ? { kind: 'ok', text: t('users.feedback.mfaUpdated') }
          : { kind: 'err', text: res.error ?? t('feedback.error') },
      );
    });
  }

  async function handleRevokeSessionsAction(u: TenantUser) {
    if (!onRevokeUserSessions) return;
    await runLocked(`revoke-sess:${u.id}`, async () => {
      setFeedback(null);
      const res = await onRevokeUserSessions(u.id);
      setFeedback(
        res.ok
          ? {
              kind: 'ok',
              text: t('users.feedback.sessionsRevoked', { ver: String(res.sessionVersion ?? (u.sessionVersion ?? 1) + 1) }),
            }
          : { kind: 'err', text: res.error ?? t('feedback.error') },
      );
    });
  }

  async function openUserAuditHistory(u: TenantUser) {
    setAuditModalUser(u);
    setUserAuditLoading(true);
    try {
      if (onFetchUserAuditLogs) {
        const res = await onFetchUserAuditLogs(u.id);
        setUserAuditLogs(res.ok && res.logs ? res.logs : []);
      } else {
        setUserAuditLogs(auditLogs.filter((l) => l.resourceId === u.id || l.actorUserId === u.id));
      }
    } finally {
      setUserAuditLoading(false);
    }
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
        <div className="space-y-6">
          {issuedTempSecret && (
            <div className="rounded-lg border border-emerald-700/80 bg-emerald-950/40 p-4 space-y-2 text-xs text-start">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="font-semibold text-emerald-200 flex items-center gap-2">
                  <KeyRound className="w-4 h-4" aria-hidden="true" />
                  <span>{t('users.tempPasswordBannerTitle')}</span>
                </div>
                <button
                  type="button"
                  onClick={() => setIssuedTempSecret(null)}
                  className="text-slate-400 hover:text-slate-200"
                  aria-label={t('common.dismiss')}
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
              <p className="text-emerald-300/90">
                {t('users.tempPasswordBannerDesc', { email: issuedTempSecret.email })}
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <code className="px-3 py-1.5 rounded bg-slate-950 border border-emerald-800/70 font-mono text-sm text-emerald-200 dir-ltr">
                  {issuedTempSecret.password}
                </code>
                <button
                  type="button"
                  onClick={() => {
                    navigator.clipboard?.writeText(issuedTempSecret.password);
                    setCopiedSecret(true);
                    window.setTimeout(() => setCopiedSecret(false), 1800);
                  }}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded border border-emerald-700/80 text-emerald-100 hover:bg-emerald-900/40"
                >
                  {copiedSecret ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                  {copiedSecret ? t('invites.copied') : t('users.copyPassword')}
                </button>
              </div>
            </div>
          )}

          {/* Dual Provisioning Mode Switcher: Create User Directly OR Send Signed Invite */}
          <section className="rounded-lg border border-slate-800 bg-[#0F172A] p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <h3 className="text-sm font-semibold text-slate-100 flex items-center gap-2">
                {provisionMode === 'invite' ? (
                  <Link2 className="w-4 h-4 text-sky-400" aria-hidden="true" />
                ) : (
                  <UserPlus className="w-4 h-4 text-sky-400" aria-hidden="true" />
                )}
                <span>{t('users.createTitle')}</span>
              </h3>
              <div
                className="inline-flex rounded-md border border-slate-700 bg-[#0B1120] p-0.5 text-xs"
                role="tablist"
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={provisionMode === 'invite'}
                  onClick={() => setProvisionMode('invite')}
                  className={`px-3 py-1.5 rounded transition-colors ${
                    provisionMode === 'invite'
                      ? 'bg-slate-800 text-white font-medium'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {t('users.modeInvite')}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={provisionMode === 'direct'}
                  onClick={() => setProvisionMode('direct')}
                  className={`px-3 py-1.5 rounded transition-colors ${
                    provisionMode === 'direct'
                      ? 'bg-slate-800 text-white font-medium'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {t('users.modeDirect')}
                </button>
              </div>
            </div>

            {provisionMode === 'invite' && onCreateInvite && onRevokeInvite ? (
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
            ) : (
              <form onSubmit={handleUserSubmit} className="grid grid-cols-1 md:grid-cols-12 gap-3 text-xs">
                <div className="md:col-span-3 space-y-1 text-start">
                  <label htmlFor="create-user-role" className="text-slate-300 font-medium">
                    {t('users.field.role')}
                  </label>
                  <select
                    id="create-user-role"
                    value={newRole}
                    onChange={(e) => {
                      setNewRole(e.target.value as WtsPortalRole);
                      setNewScopeId('');
                    }}
                    className="w-full px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
                  >
                    {WTS_PORTAL_ROLES.map((r) => (
                      <option key={r} value={r}>
                        {t(`role.${r}`)}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="md:col-span-3 space-y-1 text-start">
                  <label htmlFor="create-user-scope" className="text-slate-300 font-medium">
                    {t(createScopeRes.fieldLabelKey)}
                  </label>
                  {!createScopeRes.required ? (
                    <div className="px-3 py-2 rounded bg-[#0B1120]/60 border border-slate-800 text-slate-400">
                      {t('role.vendor_admin')}
                    </div>
                  ) : (
                    <select
                      id="create-user-scope"
                      value={newScopeId}
                      onChange={(e) => setNewScopeId(e.target.value)}
                      disabled={createScopeRes.options.length === 0}
                      className="w-full px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100 disabled:opacity-50"
                    >
                      {createScopeRes.options.length === 0 ? (
                        <option value="">—</option>
                      ) : (
                        createScopeRes.options.map((opt) => (
                          <option key={opt.id} value={opt.id}>
                            {opt.label}
                          </option>
                        ))
                      )}
                    </select>
                  )}
                </div>

                <div className="md:col-span-3 space-y-1 text-start">
                  <label htmlFor="create-user-name" className="text-slate-300 font-medium">
                    {t('users.field.fullName')}
                  </label>
                  <input
                    id="create-user-name"
                    required
                    placeholder={t('users.field.fullNamePlaceholder')}
                    value={newFullName}
                    onChange={(e) => setNewFullName(e.target.value)}
                    className="w-full px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
                  />
                </div>

                <div className="md:col-span-3 space-y-1 text-start">
                  <label htmlFor="create-user-email" className="text-slate-300 font-medium">
                    {t('users.field.email')}
                  </label>
                  <input
                    id="create-user-email"
                    type="email"
                    dir="ltr"
                    required
                    placeholder={t('users.field.emailPlaceholder')}
                    value={newEmail}
                    onChange={(e) => setNewEmail(e.target.value)}
                    className="w-full px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100 text-start"
                  />
                </div>

                <div className="md:col-span-3 space-y-1 text-start">
                  <label htmlFor="create-user-org" className="text-slate-300 font-medium">
                    {t('users.field.orgName')}
                  </label>
                  <input
                    id="create-user-org"
                    placeholder={t('users.field.orgNamePlaceholder')}
                    value={newOrgName}
                    onChange={(e) => setNewOrgName(e.target.value)}
                    className="w-full px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
                  />
                </div>

                <div className="md:col-span-4 space-y-1 text-start">
                  <label className="text-slate-300 font-medium block">
                    {t('users.field.passwordMode')}
                  </label>
                  <div className="space-y-1.5">
                    <label className="inline-flex items-center gap-2 text-slate-300 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={autoGenTempPw}
                        onChange={(e) => setAutoGenTempPw(e.target.checked)}
                        className="rounded border-slate-600 bg-[#0B1120]"
                      />
                      <span>{t('users.field.autoGeneratePassword')}</span>
                    </label>
                    {!autoGenTempPw && (
                      <input
                        type="password"
                        dir="ltr"
                        required
                        minLength={12}
                        placeholder={t('users.field.customPasswordPlaceholder')}
                        value={customTempPw}
                        onChange={(e) => setCustomTempPw(e.target.value)}
                        className="w-full px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100 text-start"
                      />
                    )}
                  </div>
                </div>

                <div className="md:col-span-3 flex flex-col justify-center gap-1.5 text-start">
                  <label className="inline-flex items-center gap-2 text-slate-300 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={mustChangePw}
                      onChange={(e) => setMustChangePw(e.target.checked)}
                      className="rounded border-slate-600 bg-[#0B1120]"
                    />
                    <span>{t('users.field.mustChangePassword')}</span>
                  </label>
                  <label className="inline-flex items-center gap-2 text-slate-300 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={newRequireMfa}
                      onChange={(e) => setNewRequireMfa(e.target.checked)}
                      className="rounded border-slate-600 bg-[#0B1120]"
                    />
                    <span>{t('users.field.requireMfa')}</span>
                  </label>
                </div>

                <div className="md:col-span-2 flex items-end">
                  <ActionButton
                    type="submit"
                    disabled={isWriteBlocked || (createScopeRes.required && createScopeRes.options.length === 0)}
                    loading={isLocked('provision-login')}
                    loadingLabel={t('users.btn.creating')}
                    className="w-full py-2.5 rounded font-medium text-white"
                    style={{ backgroundColor: 'var(--brand-primary)' }}
                  >
                    {t('users.btn.createUser')}
                  </ActionButton>
                </div>

                {createScopeRes.emptyHintKey ? (
                  <div className="md:col-span-12 rounded-md border border-amber-800/70 bg-amber-950/40 px-3 py-2 text-amber-200 flex items-start gap-2 text-start">
                    <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
                    <span>{t(createScopeRes.emptyHintKey)}</span>
                  </div>
                ) : !createScopeRes.required ? (
                  <p className="md:col-span-12 text-[11px] text-slate-400 text-start">
                    {t('users.scopeNoneNeeded')}
                  </p>
                ) : null}
              </form>
            )}
          </section>

          {/* Scoped Portal Users Governance Table */}
          <section className="rounded-lg border border-slate-800 bg-[#0F172A] overflow-hidden">
            <div className="px-5 py-4 border-b border-slate-800 flex flex-wrap items-center justify-between gap-2">
              <div className="text-start">
                <h3 className="text-sm font-semibold text-slate-100 flex items-center gap-2">
                  <Users className="w-4 h-4 text-sky-400" aria-hidden="true" />
                  <span>{t('users.scopedTitle')} ({users.length})</span>
                </h3>
                <p className="text-[11px] text-slate-400 mt-0.5">{t('users.scopedSubtitle')}</p>
              </div>
            </div>
            {users.length === 0 ? (
              <div className="p-6 text-xs text-slate-400 text-start">{t('users.emptyList')}</div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-start text-xs">
                  <thead className="bg-slate-900/70 text-slate-400 border-b border-slate-800">
                    <tr>
                      <th className="py-2.5 px-4 font-medium text-start">{t('users.col.user')}</th>
                      <th className="py-2.5 px-4 font-medium text-start">{t('users.col.role')}</th>
                      <th className="py-2.5 px-4 font-medium text-start">{t('users.col.scope')}</th>
                      <th className="py-2.5 px-4 font-medium text-start">{t('users.col.security')}</th>
                      <th className="py-2.5 px-4 font-medium text-start">{t('users.col.status')}</th>
                      <th className="py-2.5 px-4 font-medium text-end">{t('users.col.actions')}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/80">
                    {users.map((u) => {
                      const status: TenantUserStatus = u.status ?? (u.isActive ? 'active' : 'suspended');
                      const canonical = (u.canonicalRole ?? u.role) as WtsPortalRole;
                      return (
                        <tr key={u.id} className="hover:bg-slate-800/30 align-top">
                          <td className="py-3 px-4">
                            <div className="text-slate-100 font-medium">{u.fullName}</div>
                            <div className="font-mono text-[11px] text-slate-400 dir-ltr text-start">
                              {u.email}
                            </div>
                            <div className="text-[10px] text-slate-500">{u.orgName}</div>
                          </td>
                          <td className="py-3 px-4 text-slate-200 whitespace-nowrap">
                            {t(`role.${canonical}`)}
                          </td>
                          <td className="py-3 px-4 text-[11px] text-slate-300">
                            {resolveUserScopeLabel(u, workspace)}
                          </td>
                          <td className="py-3 px-4">
                            <div className="flex flex-wrap gap-1">
                              <span
                                className={`px-1.5 py-0.5 rounded text-[10px] border ${
                                  u.mfaEnabled
                                    ? 'bg-emerald-950/60 text-emerald-300 border-emerald-800/70'
                                    : u.requireMfa
                                      ? 'bg-amber-950/60 text-amber-300 border-amber-800/70'
                                      : 'bg-slate-800 text-slate-400 border-slate-700'
                                }`}
                              >
                                {u.mfaEnabled
                                  ? t('users.badge.mfaOn')
                                  : u.requireMfa
                                    ? t('users.badge.mfaRequired')
                                    : t('users.badge.mfaOff')}
                              </span>
                              {u.mustChangePassword && (
                                <span className="px-1.5 py-0.5 rounded text-[10px] border bg-amber-950/60 text-amber-200 border-amber-800/70">
                                  {t('users.badge.mustChangePw')}
                                </span>
                              )}
                              <span className="px-1.5 py-0.5 rounded text-[10px] bg-slate-900 border border-slate-700 text-slate-400 font-mono dir-ltr">
                                {t('users.badge.sessionVer', { ver: String(u.sessionVersion ?? 1) })}
                              </span>
                            </div>
                          </td>
                          <td className="py-3 px-4 whitespace-nowrap">
                            <span
                              className={`px-2 py-0.5 rounded text-[10px] border ${
                                status === 'active'
                                  ? 'bg-emerald-950/60 text-emerald-300 border-emerald-800/70'
                                  : status === 'suspended'
                                    ? 'bg-amber-950/60 text-amber-300 border-amber-800/70'
                                    : 'bg-red-950/60 text-red-300 border-red-800/70'
                              }`}
                            >
                              {t(`users.status.${status}`)}
                            </span>
                          </td>
                          <td className="py-3 px-4 text-end">
                            <div className="flex flex-wrap justify-end gap-1">
                              {onUpdateUserRoleScope && (
                                <button
                                  type="button"
                                  disabled={isWriteBlocked}
                                  onClick={() => openEditUserModal(u)}
                                  className="inline-flex items-center gap-1 px-2 py-1 rounded border border-slate-700 text-slate-200 hover:bg-slate-800 text-[10px]"
                                >
                                  <Pencil className="w-3 h-3" />
                                  {t('users.btn.editScope')}
                                </button>
                              )}
                              {status !== 'active' ? (
                                <button
                                  type="button"
                                  disabled={isWriteBlocked}
                                  onClick={() => void handleStatusAction(u, 'active')}
                                  className="inline-flex items-center gap-1 px-2 py-1 rounded border border-emerald-700/80 text-emerald-200 hover:bg-emerald-950/50 text-[10px]"
                                >
                                  <CheckCircle2 className="w-3 h-3" />
                                  {t('users.btn.activate')}
                                </button>
                              ) : (
                                <>
                                  <button
                                    type="button"
                                    disabled={isWriteBlocked}
                                    onClick={() => void handleStatusAction(u, 'suspended')}
                                    className="inline-flex items-center gap-1 px-2 py-1 rounded border border-amber-700/80 text-amber-200 hover:bg-amber-950/50 text-[10px]"
                                  >
                                    <ShieldOff className="w-3 h-3" />
                                    {t('users.btn.suspend')}
                                  </button>
                                  <button
                                    type="button"
                                    disabled={isWriteBlocked}
                                    onClick={() => void handleStatusAction(u, 'deactivated')}
                                    className="inline-flex items-center gap-1 px-2 py-1 rounded border border-red-800/80 text-red-200 hover:bg-red-950/50 text-[10px]"
                                  >
                                    <X className="w-3 h-3" />
                                    {t('users.btn.deactivate')}
                                  </button>
                                </>
                              )}
                              {onResetUserPassword && (
                                <button
                                  type="button"
                                  disabled={isWriteBlocked}
                                  onClick={() => void handleResetPwAction(u)}
                                  className="inline-flex items-center gap-1 px-2 py-1 rounded border border-sky-700/80 text-sky-200 hover:bg-sky-950/50 text-[10px]"
                                >
                                  <KeyRound className="w-3 h-3" />
                                  {t('users.btn.resetPassword')}
                                </button>
                              )}
                              {onUpdateUserMfa && (
                                <>
                                  <button
                                    type="button"
                                    disabled={isWriteBlocked}
                                    onClick={() => void handleMfaAction(u, u.requireMfa ? 'optional' : 'require')}
                                    className="inline-flex items-center gap-1 px-2 py-1 rounded border border-slate-700 text-slate-200 hover:bg-slate-800 text-[10px]"
                                  >
                                    <ShieldCheck className="w-3 h-3" />
                                    {u.requireMfa ? t('users.btn.optionalMfa') : t('users.btn.requireMfa')}
                                  </button>
                                  {u.mfaEnabled && (
                                    <button
                                      type="button"
                                      disabled={isWriteBlocked}
                                      onClick={() => void handleMfaAction(u, 'reset')}
                                      className="inline-flex items-center gap-1 px-2 py-1 rounded border border-amber-700/80 text-amber-200 hover:bg-amber-950/50 text-[10px]"
                                    >
                                      {t('users.btn.resetMfa')}
                                    </button>
                                  )}
                                </>
                              )}
                              {onRevokeUserSessions && (
                                <button
                                  type="button"
                                  disabled={isWriteBlocked}
                                  onClick={() => void handleRevokeSessionsAction(u)}
                                  className="inline-flex items-center gap-1 px-2 py-1 rounded border border-rose-800/80 text-rose-200 hover:bg-rose-950/50 text-[10px]"
                                >
                                  <LogOut className="w-3 h-3" />
                                  {t('users.btn.revokeSessions')}
                                </button>
                              )}
                              <button
                                type="button"
                                onClick={() => void openUserAuditHistory(u)}
                                className="inline-flex items-center gap-1 px-2 py-1 rounded border border-slate-700 text-slate-300 hover:bg-slate-800 text-[10px]"
                              >
                                <History className="w-3 h-3" />
                                {t('users.btn.auditHistory')}
                              </button>
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          {/* Edit Role & Scope Modal */}
          {editingUser && (
            <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/75 p-4">
              <div className="w-full max-w-lg rounded-xl border border-slate-700 bg-[#0F172A] p-5 space-y-4 text-xs text-start">
                <div className="flex items-center justify-between border-b border-slate-800 pb-3">
                  <div>
                    <h4 className="text-sm font-semibold text-slate-100">{t('users.editModalTitle')}</h4>
                    <p className="font-mono text-[11px] text-slate-400 dir-ltr">{editingUser.email}</p>
                  </div>
                  <button
                    type="button"
                    onClick={() => setEditingUser(null)}
                    className="p-1 rounded text-slate-400 hover:text-slate-100"
                    aria-label={t('common.close')}
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>
                <form onSubmit={handleSaveEditUser} className="space-y-3">
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div className="space-y-1">
                      <label className="text-slate-300 font-medium">{t('users.field.fullName')}</label>
                      <input
                        required
                        value={editFullName}
                        onChange={(e) => setEditFullName(e.target.value)}
                        className="w-full px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
                      />
                    </div>
                    <div className="space-y-1">
                      <label className="text-slate-300 font-medium">{t('users.field.orgName')}</label>
                      <input
                        required
                        value={editOrgName}
                        onChange={(e) => setEditOrgName(e.target.value)}
                        className="w-full px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
                      />
                    </div>
                  </div>
                  <div className="space-y-1">
                    <label className="text-slate-300 font-medium">{t('users.field.role')}</label>
                    <select
                      value={editRole}
                      onChange={(e) => {
                        setEditRole(e.target.value as WtsPortalRole);
                        setEditScopeId('');
                      }}
                      className="w-full px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
                    >
                      {WTS_PORTAL_ROLES.map((r) => (
                        <option key={r} value={r}>
                          {t(`role.${r}`)}
                        </option>
                      ))}
                    </select>
                  </div>
                  {editScopeRes.required && (
                    <div className="space-y-1">
                      <label className="text-slate-300 font-medium">{t(editScopeRes.fieldLabelKey)}</label>
                      <select
                        value={editScopeId}
                        onChange={(e) => setEditScopeId(e.target.value)}
                        disabled={editScopeRes.options.length === 0}
                        className="w-full px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100 disabled:opacity-50"
                      >
                        {editScopeRes.options.length === 0 ? (
                          <option value="">—</option>
                        ) : (
                          editScopeRes.options.map((opt) => (
                            <option key={opt.id} value={opt.id}>
                              {opt.label}
                            </option>
                          ))
                        )}
                      </select>
                      {editScopeRes.emptyHintKey && (
                        <p className="text-[11px] text-amber-300">{t(editScopeRes.emptyHintKey)}</p>
                      )}
                    </div>
                  )}
                  <label className="inline-flex items-center gap-2 text-slate-300 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={editRequireMfa}
                      onChange={(e) => setEditRequireMfa(e.target.checked)}
                      className="rounded border-slate-600 bg-[#0B1120]"
                    />
                    <span>{t('users.field.requireMfa')}</span>
                  </label>
                  <div className="flex justify-end gap-2 pt-2 border-t border-slate-800">
                    <button
                      type="button"
                      onClick={() => setEditingUser(null)}
                      className="px-3 py-1.5 rounded border border-slate-700 text-slate-300 hover:bg-slate-800"
                    >
                      {t('common.cancel')}
                    </button>
                    <ActionButton
                      type="submit"
                      loading={isLocked(`edit-user:${editingUser.id}`)}
                      disabled={editScopeRes.required && editScopeRes.options.length === 0}
                      className="px-4 py-1.5 rounded text-white font-medium"
                      style={{ backgroundColor: 'var(--brand-primary)' }}
                    >
                      {t('common.save')}
                    </ActionButton>
                  </div>
                </form>
              </div>
            </div>
          )}

          {/* User Audit History Modal */}
          {auditModalUser && (
            <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/75 p-4">
              <div className="w-full max-w-2xl max-h-[80vh] flex flex-col rounded-xl border border-slate-700 bg-[#0F172A] overflow-hidden text-xs text-start">
                <div className="flex items-center justify-between px-5 py-4 border-b border-slate-800">
                  <div>
                    <h4 className="text-sm font-semibold text-slate-100">{t('users.auditModalTitle')}</h4>
                    <p className="font-mono text-[11px] text-slate-400 dir-ltr">
                      {auditModalUser.fullName} · {auditModalUser.email}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => setAuditModalUser(null)}
                    className="p-1 rounded text-slate-400 hover:text-slate-100"
                    aria-label={t('common.close')}
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>
                <div className="flex-1 overflow-y-auto p-5 divide-y divide-slate-800/80">
                  {userAuditLoading ? (
                    <div className="py-6 text-center text-slate-400">{t('feedback.processingTitle')}</div>
                  ) : userAuditLogs.length === 0 ? (
                    <div className="py-6 text-center text-slate-400">{t('users.auditEmpty')}</div>
                  ) : (
                    userAuditLogs.map((log) => (
                      <div key={log.id} className="py-2.5 flex flex-wrap items-start justify-between gap-2">
                        <div className="space-y-0.5">
                          <div className="flex items-center gap-2">
                            <span className="font-mono font-medium text-slate-100 dir-ltr">{log.action}</span>
                            <span
                              className={`px-1.5 py-0.5 rounded text-[10px] border ${
                                log.outcome === 'allowed'
                                  ? 'bg-emerald-950/60 text-emerald-300 border-emerald-800/70'
                                  : 'bg-red-950/60 text-red-300 border-red-800/70'
                              }`}
                            >
                              {log.outcome}
                            </span>
                          </div>
                          {log.reason && <div className="text-slate-400">{log.reason}</div>}
                        </div>
                        <div className="font-mono text-[10px] text-slate-500 dir-ltr">
                          {(log.createdAt || '').slice(0, 19).replace('T', ' ')}
                        </div>
                      </div>
                    ))
                  )}
                </div>
              </div>
            </div>
          )}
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
