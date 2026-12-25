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
  Client,
  DispatchTrip,
  HealthFacility,
  PortalInviteLink,
  SettlementLedgerEntry,
  Subcontractor,
  TenantUser,
  TenantUserStatus,
  TenantWorkspaceData,
  WaterSource,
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
import { EntityActionBar } from './ui/EntityActionBar';

type ControlTab =
  | 'pipeline'
  | 'clients'
  | 'subcontractors'
  | 'beneficiaries'
  | 'sources'
  | 'registrations'
  | 'users'
  | 'invites'
  | 'media'
  | 'dispatch'
  | 'capa'
  | 'settlements'
  | 'audit'
  | 'account';

import { WorkbookAdapterProfile } from '../utils/excelAdapters';
import { LTA_RATES_28 } from '../data/phase1Schema';
import { AuthenticatedSession } from '../services/authService';
import { PortalAccountPanel } from './PortalAccountPanel';
import { notifyWorkspaceMutated } from '../utils/workspaceSync';

interface PartnerRegistrationItem {
  party_type: 'client' | 'subcontractor' | 'water_source' | 'beneficiary';
  portal_role: WtsPortalRole;
  party_id: string;
  code?: string;
  name?: string;
  governorate?: string;
  detail?: string;
  onboarding_status: 'self_registered' | 'approved' | 'suspended' | 'rejected';
  entity_status?: string;
  admin_name?: string;
  admin_email?: string;
  admin_phone?: string;
  linked_client_id?: string | null;
  linked_contract_id?: string | null;
  linked_lta_rate_id?: number | null;
  created_at?: string;
}

export interface ClientCrudPayload {
  clientCode: string;
  clientName: string;
  currency: string;
  defaultFrcMinPpm: number;
  defaultFrcMaxPpm: number;
  status?: 'active' | 'inactive';
}

export interface SubcontractorCrudPayload {
  vendorCode: string;
  vendorName: string;
  contactPerson: string;
  phone: string;
  taxId?: string;
  status?: 'active' | 'inactive' | 'suspended';
}

export interface BeneficiaryHfCrudPayload {
  clientId?: string;
  hfCode: string;
  hfName: string;
  governorate: string;
  district?: string;
  hubDestination?: string;
  focalPointName?: string;
  focalPointPhone?: string;
  focalPointEmail?: string;
  targetMonthlyLiters: number;
  durationMonths: number;
  storageTankCapacityL?: number;
  status?: 'active' | 'inactive';
}

export interface WaterSourceCrudPayload {
  code: string;
  name: string;
  governorate: string;
  district?: string;
  authorityApprovalNo?: string;
  dailyCapacityM3: number;
  costPerM3Usd: number;
  ownerName?: string;
  ownerPhone?: string;
  isBackup: boolean;
}

interface VendorControlPlaneProps {
  workspace: TenantWorkspaceData;
  isWriteBlocked: boolean;
  onOpenExcelAdapter?: (profile: WorkbookAdapterProfile) => void;
  onCreateClient?: (payload: ClientCrudPayload) => Promise<{ ok: boolean; error?: string }>;
  onUpdateClient?: (clientId: string, payload: Partial<ClientCrudPayload>) => Promise<{ ok: boolean; error?: string }>;
  onDeactivateClient?: (clientId: string) => Promise<{ ok: boolean; error?: string }>;
  onCreateSubcontractor?: (payload: SubcontractorCrudPayload) => Promise<{ ok: boolean; error?: string }>;
  onUpdateSubcontractor?: (subcontractorId: string, payload: Partial<SubcontractorCrudPayload>) => Promise<{ ok: boolean; error?: string }>;
  onDeactivateSubcontractor?: (subcontractorId: string) => Promise<{ ok: boolean; error?: string }>;
  onCreateBeneficiaryHf?: (payload: BeneficiaryHfCrudPayload) => Promise<{ ok: boolean; error?: string }>;
  onUpdateBeneficiaryHf?: (facilityId: number, payload: Partial<BeneficiaryHfCrudPayload>) => Promise<{ ok: boolean; error?: string }>;
  onDeactivateBeneficiaryHf?: (facilityId: number) => Promise<{ ok: boolean; error?: string }>;
  onCreateWaterSource?: (payload: WaterSourceCrudPayload) => Promise<{ ok: boolean; error?: string }>;
  onUpdateWaterSource?: (sourceId: string, payload: Partial<WaterSourceCrudPayload>) => Promise<{ ok: boolean; error?: string }>;
  onDeactivateWaterSource?: (sourceId: string) => Promise<{ ok: boolean; error?: string }>;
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
  session?: AuthenticatedSession | null;
  onSessionPatched?: (patch: Partial<AuthenticatedSession>) => void;
  onOpenImport?: (entityHint?: string) => void;
}

export function VendorControlPlane({
  workspace,
  isWriteBlocked,
  onOpenExcelAdapter,
  onCreateClient,
  onUpdateClient,
  onDeactivateClient,
  onCreateSubcontractor,
  onUpdateSubcontractor,
  onDeactivateSubcontractor,
  onCreateBeneficiaryHf,
  onUpdateBeneficiaryHf,
  onDeactivateBeneficiaryHf,
  onCreateWaterSource,
  onUpdateWaterSource,
  onDeactivateWaterSource,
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
  session = null,
  onSessionPatched,
  onOpenImport,
}: VendorControlPlaneProps) {
  const { t } = useI18n();
  // Partner Registrations Queue state
  const [partnerRegs, setPartnerRegs] = useState<PartnerRegistrationItem[]>([]);
  const [regsLoading, setRegsLoading] = useState(false);
  const [autoApproveSelfReg, setAutoApproveSelfReg] = useState(false);
  const [autoApproveSaving, setAutoApproveSaving] = useState(false);
  const [reviewTarget, setReviewTarget] = useState<PartnerRegistrationItem | null>(null);
  const [linkClientId, setLinkClientId] = useState('');
  const [linkContractId, setLinkContractId] = useState('');
  const [linkLtaRateId, setLinkLtaRateId] = useState('');
  const [linkContractRef, setLinkContractRef] = useState('');
  const [linkPermitNo, setLinkPermitNo] = useState('');
  const [reviewBusy, setReviewBusy] = useState(false);

  async function loadPartnerRegistrations() {
    setRegsLoading(true);
    try {
      const opts: RequestInit = { credentials: 'include', headers: { Accept: 'application/json' } };
      const [regRes, setRes] = await Promise.all([
        fetch('/api/admin/partner-registrations', opts).catch(() => null),
        fetch('/api/admin/erp-settings', opts).catch(() => null),
      ]);
      if (regRes?.ok) {
        const data = (await regRes.json().catch(() => ({}))) as { items?: PartnerRegistrationItem[] };
        setPartnerRegs(data.items ?? []);
      }
      if (setRes?.ok) {
        const sdata = (await setRes.json().catch(() => ({}))) as { auto_approve_self_registration?: boolean };
        setAutoApproveSelfReg(Boolean(sdata.auto_approve_self_registration));
      }
    } finally {
      setRegsLoading(false);
    }
  }

  useEffect(() => {
    void loadPartnerRegistrations();
  }, [workspace.info.slug]);

  async function handleToggleAutoApprove(nextVal: boolean) {
    if (isWriteBlocked) return;
    setAutoApproveSaving(true);
    try {
      const res = await fetch('/api/admin/erp-settings', {
        method: 'PATCH',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'X-Requested-With': 'XMLHttpRequest',
        },
        body: JSON.stringify({ auto_approve_self_registration: nextVal }),
      });
      if (res.ok) {
        setAutoApproveSelfReg(nextVal);
        setFeedback({ kind: 'ok', text: t('regQueue.autoApproveLabel') });
      }
    } finally {
      setAutoApproveSaving(false);
    }
  }

  async function handleReviewRegistration(
    item: PartnerRegistrationItem,
    action: 'approve' | 'suspend' | 'reject',
    links?: Record<string, unknown>,
  ) {
    if (isWriteBlocked) return;
    setReviewBusy(true);
    setFeedback(null);
    try {
      const res = await fetch(
        `/api/admin/partner-registrations/${item.party_type}/${encodeURIComponent(item.party_id)}/review`,
        {
          method: 'POST',
          credentials: 'include',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            'X-Requested-With': 'XMLHttpRequest',
          },
          body: JSON.stringify({ action, ...(links ?? {}) }),
        },
      );
      const data = (await res.json().catch(() => ({}))) as { detail?: string };
      if (!res.ok) {
        setFeedback({ kind: 'err', text: data.detail ?? t('feedback.error') });
        return;
      }
      setReviewTarget(null);
      setFeedback({
        kind: 'ok',
        text: `${item.name ?? item.code ?? item.party_id} — ${t(`regQueue.status.${action === 'approve' ? 'approved' : action === 'suspend' ? 'suspended' : 'rejected'}`)}`,
      });
      notifyWorkspaceMutated(
        ['clients', 'subcontractors', 'facilities', 'beneficiaries', 'water_sources', 'users'],
        'VendorControlPlane.partnerRegistrationReview',
      );
      void loadPartnerRegistrations();
    } finally {
      setReviewBusy(false);
    }
  }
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

  // Client CRUD form state
  const [editingClient, setEditingClient] = useState<Client | null>(null);
  const [clCode, setClCode] = useState('');
  const [clName, setClName] = useState('');
  const [clCurrency, setClCurrency] = useState('USD');
  const [clFrcMin, setClFrcMin] = useState('0.20');
  const [clFrcMax, setClFrcMax] = useState('0.50');

  // Subcontractor CRUD form state
  const [editingSub, setEditingSub] = useState<Subcontractor | null>(null);
  const [subCode, setSubCode] = useState('');
  const [subName, setSubName] = useState('');
  const [subContact, setSubContact] = useState('');
  const [subPhone, setSubPhone] = useState('');
  const [subTaxId, setSubTaxId] = useState('');

  // Beneficiary / HF CRUD form state
  const [editingHf, setEditingHf] = useState<HealthFacility | null>(null);
  const [hfCode, setHfCode] = useState('');
  const [hfName, setHfName] = useState('');
  const [hfClientId, setHfClientId] = useState(workspace.clients[0]?.clientId ?? '');
  const [hfGov, setHfGov] = useState('Aden');
  const [hfDistrict, setHfDistrict] = useState('');
  const [hfHubDest, setHfHubDest] = useState('Aden FO | Aden');
  const [hfFocalName, setHfFocalName] = useState('');
  const [hfFocalPhone, setHfFocalPhone] = useState('');
  const [hfFocalEmail, setHfFocalEmail] = useState('');
  const [hfMonthlyLiters, setHfMonthlyLiters] = useState('100000');
  const [hfDurationMonths, setHfDurationMonths] = useState('3');
  const [hfTankCapacity, setHfTankCapacity] = useState('20000');

  // Water Source CRUD form state
  const [editingSource, setEditingSource] = useState<WaterSource | null>(null);
  const [wsCode, setWsCode] = useState('');
  const [wsName, setWsName] = useState('');
  const [wsGov, setWsGov] = useState('Aden');
  const [wsDistrict, setWsDistrict] = useState('');
  const [wsPermit, setWsPermit] = useState('');
  const [wsCapacity, setWsCapacity] = useState('250');
  const [wsCost, setWsCost] = useState('0.45');
  const [wsOwner, setWsOwner] = useState('');
  const [wsOwnerPhone, setWsOwnerPhone] = useState('');
  const [wsIsBackup, setWsIsBackup] = useState(false);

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

  async function handleClientSubmit(e: FormEvent) {
    e.preventDefault();
    await runLocked('crud-client', async () => {
      setFeedback(null);
      if (isWriteBlocked) {
        setFeedback({ kind: 'err', text: t('users.feedback.writeBlocked') });
        return;
      }
      const payload: ClientCrudPayload = {
        clientCode: clCode.trim().toUpperCase(),
        clientName: clName.trim(),
        currency: clCurrency,
        defaultFrcMinPpm: Number(clFrcMin) || 0.2,
        defaultFrcMaxPpm: Number(clFrcMax) || 0.5,
      };
      const res = editingClient
        ? await onUpdateClient?.(editingClient.clientId, payload)
        : await onCreateClient?.(payload);
      if (res?.ok) {
        setFeedback({
          kind: 'ok',
          text: t(editingClient ? 'vcp.clients.updated' : 'vcp.clients.created', { code: payload.clientCode }),
        });
        setEditingClient(null);
        setClCode('');
        setClName('');
        setClCurrency('USD');
        setClFrcMin('0.20');
        setClFrcMax('0.50');
      } else {
        setFeedback({ kind: 'err', text: res?.error ?? t('feedback.error') });
      }
    });
  }

  async function handleToggleClientStatus(c: Client) {
    await runLocked(`client-status:${c.clientId}`, async () => {
      setFeedback(null);
      if (c.status === 'active') {
        const res = await onDeactivateClient?.(c.clientId);
        if (res?.ok) setFeedback({ kind: 'ok', text: t('vcp.clients.deactivated', { code: c.clientCode }) });
        else setFeedback({ kind: 'err', text: res?.error ?? t('feedback.error') });
      } else {
        const res = await onUpdateClient?.(c.clientId, { status: 'active' });
        if (res?.ok) setFeedback({ kind: 'ok', text: t('vcp.clients.activated', { code: c.clientCode }) });
        else setFeedback({ kind: 'err', text: res?.error ?? t('feedback.error') });
      }
    });
  }

  async function handleSubcontractorSubmit(e: FormEvent) {
    e.preventDefault();
    await runLocked('crud-subcontractor', async () => {
      setFeedback(null);
      if (isWriteBlocked) {
        setFeedback({ kind: 'err', text: t('users.feedback.writeBlocked') });
        return;
      }
      const payload: SubcontractorCrudPayload = {
        vendorCode: subCode.trim().toUpperCase(),
        vendorName: subName.trim(),
        contactPerson: subContact.trim(),
        phone: subPhone.trim(),
        taxId: subTaxId.trim(),
      };
      const res = editingSub
        ? await onUpdateSubcontractor?.(editingSub.subcontractorId, payload)
        : await onCreateSubcontractor?.(payload);
      if (res?.ok) {
        setFeedback({
          kind: 'ok',
          text: t(editingSub ? 'vcp.subs.updated' : 'vcp.subs.created', { code: payload.vendorCode }),
        });
        setEditingSub(null);
        setSubCode('');
        setSubName('');
        setSubContact('');
        setSubPhone('');
        setSubTaxId('');
      } else {
        setFeedback({ kind: 'err', text: res?.error ?? t('feedback.error') });
      }
    });
  }

  async function handleToggleSubStatus(s: Subcontractor) {
    await runLocked(`sub-status:${s.subcontractorId}`, async () => {
      setFeedback(null);
      if (s.status === 'active') {
        const res = await onDeactivateSubcontractor?.(s.subcontractorId);
        if (res?.ok) setFeedback({ kind: 'ok', text: t('vcp.subs.deactivated', { code: s.vendorCode }) });
        else setFeedback({ kind: 'err', text: res?.error ?? t('feedback.error') });
      } else {
        const res = await onUpdateSubcontractor?.(s.subcontractorId, { status: 'active' });
        if (res?.ok) setFeedback({ kind: 'ok', text: t('vcp.subs.activated', { code: s.vendorCode }) });
        else setFeedback({ kind: 'err', text: res?.error ?? t('feedback.error') });
      }
    });
  }

  async function handleBeneficiarySubmit(e: FormEvent) {
    e.preventDefault();
    await runLocked('crud-beneficiary', async () => {
      setFeedback(null);
      if (isWriteBlocked) {
        setFeedback({ kind: 'err', text: t('users.feedback.writeBlocked') });
        return;
      }
      const payload: BeneficiaryHfCrudPayload = {
        clientId: hfClientId || workspace.clients[0]?.clientId,
        hfCode: hfCode.trim().toUpperCase(),
        hfName: hfName.trim(),
        governorate: hfGov.trim() || 'Aden',
        district: hfDistrict.trim(),
        hubDestination: hfHubDest,
        focalPointName: hfFocalName.trim(),
        focalPointPhone: hfFocalPhone.trim(),
        focalPointEmail: hfFocalEmail.trim(),
        targetMonthlyLiters: Math.max(0, Number(hfMonthlyLiters) || 100000),
        durationMonths: Math.max(1, Number(hfDurationMonths) || 3),
        storageTankCapacityL: Math.max(0, Number(hfTankCapacity) || 20000),
      };
      const res = editingHf
        ? await onUpdateBeneficiaryHf?.(editingHf.id, payload)
        : await onCreateBeneficiaryHf?.(payload);
      if (res?.ok) {
        setFeedback({
          kind: 'ok',
          text: t(editingHf ? 'vcp.beneficiaries.updated' : 'vcp.beneficiaries.created', { name: payload.hfName }),
        });
        setEditingHf(null);
        setHfCode('');
        setHfName('');
        setHfDistrict('');
        setHfFocalName('');
        setHfFocalPhone('');
        setHfFocalEmail('');
      } else {
        setFeedback({ kind: 'err', text: res?.error ?? t('feedback.error') });
      }
    });
  }

  async function handleToggleHfStatus(f: HealthFacility) {
    await runLocked(`hf-status:${f.id}`, async () => {
      setFeedback(null);
      if (f.isActive) {
        const res = await onDeactivateBeneficiaryHf?.(f.id);
        if (res?.ok) setFeedback({ kind: 'ok', text: t('vcp.beneficiaries.deactivated', { name: f.name }) });
        else setFeedback({ kind: 'err', text: res?.error ?? t('feedback.error') });
      } else {
        const res = await onUpdateBeneficiaryHf?.(f.id, { status: 'active' });
        if (res?.ok) setFeedback({ kind: 'ok', text: t('vcp.beneficiaries.updated', { name: f.name }) });
        else setFeedback({ kind: 'err', text: res?.error ?? t('feedback.error') });
      }
    });
  }

  async function handleWaterSourceSubmit(e: FormEvent) {
    e.preventDefault();
    await runLocked('crud-water-source', async () => {
      setFeedback(null);
      if (isWriteBlocked) {
        setFeedback({ kind: 'err', text: t('users.feedback.writeBlocked') });
        return;
      }
      const payload: WaterSourceCrudPayload = {
        code: wsCode.trim().toUpperCase(),
        name: wsName.trim(),
        governorate: wsGov.trim() || 'Aden',
        district: wsDistrict.trim(),
        authorityApprovalNo: wsPermit.trim(),
        dailyCapacityM3: Math.max(0, Number(wsCapacity) || 0),
        costPerM3Usd: Math.max(0, Number(wsCost) || 0),
        ownerName: wsOwner.trim(),
        ownerPhone: wsOwnerPhone.trim(),
        isBackup: wsIsBackup,
      };
      const res = editingSource
        ? await onUpdateWaterSource?.(editingSource.id, payload)
        : await onCreateWaterSource?.(payload);
      if (res?.ok) {
        setFeedback({
          kind: 'ok',
          text: t(editingSource ? 'vcp.sources.updated' : 'vcp.sources.created', { code: payload.code }),
        });
        setEditingSource(null);
        setWsCode('');
        setWsName('');
        setWsDistrict('');
        setWsPermit('');
        setWsOwner('');
        setWsOwnerPhone('');
        setWsIsBackup(false);
      } else {
        setFeedback({ kind: 'err', text: res?.error ?? t('feedback.error') });
      }
    });
  }

  async function handleSuspendSource(s: WaterSource) {
    await runLocked(`suspend-source:${s.id}`, async () => {
      setFeedback(null);
      const res = await onDeactivateWaterSource?.(s.id);
      if (res?.ok) setFeedback({ kind: 'ok', text: t('vcp.sources.deactivated', { code: s.code }) });
      else setFeedback({ kind: 'err', text: res?.error ?? t('feedback.error') });
    });
  }

  const pipelineStages = [
    { label: t('vcp.pipeline.clientLtas'), count: workspace.contracts.length, sub: `${workspace.clients.length}`, icon: Building2 },
    { label: t('vcp.pipeline.approvedSources'), count: approvedSources.length, sub: `${approvedSources.length} / ${sources.length}`, icon: Droplets },
    { label: t('vcp.pipeline.readyTankers'), count: fleetStats.total - fleetStats.expiredF01, sub: `${fleetStats.backupRatioPct}%`, icon: Truck },
    { label: t('vcp.pipeline.activeDispatches'), count: trips.length, sub: `${trips.filter((tr) => tr.beneficiaryStatus === 'pending').length}`, icon: FlaskConical },
    { label: t('vcp.pipeline.greenLitAr'), count: greenLitTrips.length, sub: `$${totalArUsd.toFixed(0)}`, icon: CheckCircle2 },
    { label: t('vcp.pipeline.bankSettlements'), count: settlements.length, sub: `$${totalMarginUsd.toFixed(0)}`, icon: Banknote },
  ];

  const tabs: { id: ControlTab; label: string }[] = [
    { id: 'pipeline', label: t('vcp.tab.pipeline') },
    { id: 'clients', label: `${t('vcp.tab.clients')} (${workspace.clients.length})` },
    { id: 'subcontractors', label: `${t('vcp.tab.subcontractors')} (${workspace.subcontractors.length})` },
    { id: 'beneficiaries', label: `${t('vcp.tab.beneficiaries')} (${workspace.facilities.length})` },
    { id: 'sources', label: `${t('vcp.tab.sources')} (${sources.length})` },
    {
      id: 'registrations',
      label: `${t('regQueue.tabLabel')} (${partnerRegs.filter((r) => r.onboarding_status === 'self_registered').length}/${partnerRegs.length})`,
    },
    { id: 'users', label: `${t('vcp.tab.users')} (${users.length})` },
    { id: 'invites', label: `${t('vcp.tab.invites')} (${portalInvites.length})` },
    { id: 'dispatch', label: `${t('vcp.tab.dispatch')} (${trips.length})` },
    { id: 'capa', label: `${t('vcp.tab.capa')} (${openCapas.length})` },
    { id: 'settlements', label: `${t('vcp.tab.settlements')} (${settlements.length})` },
    { id: 'media', label: `${t('vcp.tab.media')} (${mediaAssets.length})` },
    { id: 'audit', label: `${t('vcp.tab.audit')} (${auditLogs.length})` },
    { id: 'account', label: t('account.navLabel') },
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
          <EntityActionBar
            size="sm"
            addLabel={t('vcp.quickAddEntity')}
            importLabel={t('actionBar.importCsvXlsx')}
            onAdd={() => {
              if (tab === 'pipeline' || tab === 'audit' || tab === 'account') {
                setTab('clients');
              } else if (tab === 'clients' || tab === 'subcontractors' || tab === 'beneficiaries' || tab === 'sources') {
                const input = document.querySelector<HTMLInputElement>('main form input');
                input?.focus();
              } else {
                setTab('beneficiaries');
              }
            }}
            onImport={
              onOpenImport
                ? () =>
                    onOpenImport(
                      tab === 'sources'
                        ? t('wb.sheet.sources')
                        : tab === 'beneficiaries'
                          ? t('wb.sheet.beneficiaries')
                          : tab === 'subcontractors'
                            ? t('wb.sheet.rateCard')
                            : t('wb.sheet.budget'),
                    )
                : undefined
            }
            canAdd={!isWriteBlocked}
            canImport={!isWriteBlocked && Boolean(onOpenImport)}
          />
          {openCapas.length > 0 && (
            <button
              type="button"
              onClick={() => setTab('capa')}
              className="inline-flex items-center gap-2 px-3 py-1.5 rounded-md border border-red-800/80 bg-red-950/50 text-xs text-red-200 whitespace-nowrap"
            >
              <ShieldAlert className="w-4 h-4" aria-hidden="true" />
              {t('vcp.btn.openCapaBadge', { count: String(openCapas.length) })}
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
            <div className="rounded-lg border border-slate-800 bg-[#0F172A] p-5 space-y-1 text-start">
              <div className="text-xs text-slate-400">{t('vcp.pipeline.grossMarginTitle')}</div>
              <div className="text-3xl font-semibold text-emerald-300 tabular-nums dir-ltr text-start">
                ${totalMarginUsd.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
              </div>
              <div className="text-[11px] text-slate-500 dir-ltr text-start">
                AR ${totalArUsd.toFixed(2)} − AP ${totalApUsd.toFixed(2)}
              </div>
            </div>
            <div className="rounded-lg border border-slate-800 bg-[#0F172A] p-5 space-y-1 text-start">
              <div className="text-xs text-slate-400">{t('vcp.pipeline.backupFleetTitle')}</div>
              <div className="text-3xl font-semibold text-slate-50 tabular-nums">
                {fleetStats.backupRatioPct}%
              </div>
              <div className="text-[11px] text-slate-500">
                {t('vcp.pipeline.backupFleetSub', { backup: String(fleetStats.backup), total: String(fleetStats.total) })}
              </div>
            </div>
            <div className="rounded-lg border border-slate-800 bg-[#0F172A] p-5 space-y-1 text-start">
              <div className="text-xs text-slate-400">{t('vcp.pipeline.firewallDenialsTitle')}</div>
              <div className="text-3xl font-semibold text-amber-300 tabular-nums">
                {deniedAuditCount}
              </div>
              <div className="text-[11px] text-slate-500">
                {t('vcp.pipeline.firewallDenialsSub')}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* TAB: Clients Directory CRUD */}
      {tab === 'clients' && (
        <div className="space-y-6">
          <section className="rounded-lg border border-slate-800 bg-[#0F172A] p-5 space-y-4 text-start">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="text-sm font-semibold text-slate-100">
                  {editingClient ? t('vcp.clients.editTitle') : t('vcp.clients.addTitle')}
                </h3>
                <p className="text-xs text-slate-400">{t('vcp.clients.subtitle')}</p>
              </div>
              {editingClient && (
                <button
                  type="button"
                  onClick={() => {
                    setEditingClient(null);
                    setClCode('');
                    setClName('');
                  }}
                  className="px-2.5 py-1 rounded border border-slate-700 text-xs text-slate-300 hover:bg-slate-800"
                >
                  {t('common.cancel')}
                </button>
              )}
            </div>
            <form onSubmit={handleClientSubmit} className="grid grid-cols-1 md:grid-cols-12 gap-3 text-xs">
              <div className="md:col-span-2 space-y-1">
                <label className="text-slate-300 font-medium">{t('vcp.clients.code')}</label>
                <input
                  required
                  dir="ltr"
                  value={clCode}
                  onChange={(e) => setClCode(e.target.value)}
                  placeholder="ORG-01"
                  className="w-full px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100 text-start"
                />
              </div>
              <div className="md:col-span-4 space-y-1">
                <label className="text-slate-300 font-medium">{t('vcp.clients.name')}</label>
                <input
                  required
                  value={clName}
                  onChange={(e) => setClName(e.target.value)}
                  placeholder="Client Organization Name"
                  className="w-full px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
                />
              </div>
              <div className="md:col-span-2 space-y-1">
                <label className="text-slate-300 font-medium">{t('vcp.clients.currency')}</label>
                <select
                  value={clCurrency}
                  onChange={(e) => setClCurrency(e.target.value)}
                  className="w-full px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
                >
                  <option value="USD">USD</option>
                  <option value="YER">YER</option>
                  <option value="SAR">SAR</option>
                </select>
              </div>
              <div className="md:col-span-1 space-y-1">
                <label className="text-slate-300 font-medium">{t('vcp.clients.frcMin')}</label>
                <input
                  type="number"
                  step="0.05"
                  min="0"
                  max="5"
                  value={clFrcMin}
                  onChange={(e) => setClFrcMin(e.target.value)}
                  className="w-full px-2 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
                />
              </div>
              <div className="md:col-span-1 space-y-1">
                <label className="text-slate-300 font-medium">{t('vcp.clients.frcMax')}</label>
                <input
                  type="number"
                  step="0.05"
                  min="0"
                  max="5"
                  value={clFrcMax}
                  onChange={(e) => setClFrcMax(e.target.value)}
                  className="w-full px-2 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
                />
              </div>
              <div className="md:col-span-2 flex items-end">
                <ActionButton
                  type="submit"
                  disabled={isWriteBlocked}
                  loading={isLocked('crud-client')}
                  className="w-full py-2 px-3 rounded font-medium text-white"
                  style={{ backgroundColor: 'var(--brand-primary)' }}
                >
                  <Plus className="w-3.5 h-3.5" aria-hidden="true" />
                  {editingClient ? t('common.save') : t('vcp.clients.addBtn')}
                </ActionButton>
              </div>
            </form>
          </section>

          <section className="rounded-lg border border-slate-800 bg-[#0F172A] overflow-hidden">
            <div className="px-5 py-4 border-b border-slate-800 text-start">
              <h3 className="text-sm font-semibold text-slate-100">
                {t('vcp.clients.title')} ({workspace.clients.length})
              </h3>
            </div>
            {workspace.clients.length === 0 ? (
              <div className="p-6 text-xs text-slate-400 text-start">{t('vcp.clients.empty')}</div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-start text-xs">
                  <thead className="bg-slate-900/70 text-slate-400 border-b border-slate-800">
                    <tr>
                      <th className="py-2.5 px-4 font-medium text-start">{t('vcp.clients.code')}</th>
                      <th className="py-2.5 px-4 font-medium text-start">{t('vcp.clients.name')}</th>
                      <th className="py-2.5 px-4 font-medium text-start">{t('vcp.clients.currency')}</th>
                      <th className="py-2.5 px-4 font-medium text-start">{t('vcp.clients.frcMin')} / {t('vcp.clients.frcMax')}</th>
                      <th className="py-2.5 px-4 font-medium text-start">{t('vcp.common.status')}</th>
                      <th className="py-2.5 px-4 font-medium text-end">{t('vcp.common.actions')}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/80">
                    {workspace.clients.map((c) => (
                      <tr key={c.clientId} className="hover:bg-slate-800/30">
                        <td className="py-2.5 px-4 font-mono text-sky-300 dir-ltr text-start">{c.clientCode}</td>
                        <td className="py-2.5 px-4 text-slate-100 font-medium">{c.clientName}</td>
                        <td className="py-2.5 px-4 font-mono text-slate-300">{c.currency}</td>
                        <td className="py-2.5 px-4 tabular-nums text-slate-300 dir-ltr text-start">
                          {c.defaultFrcMinPpm.toFixed(2)} – {c.defaultFrcMaxPpm.toFixed(2)} mg/L
                        </td>
                        <td className="py-2.5 px-4">
                          <span className={`px-2 py-0.5 rounded text-[10px] border ${c.status === 'active' ? 'bg-emerald-950/60 text-emerald-300 border-emerald-800/70' : 'bg-slate-800 text-slate-400 border-slate-700'}`}>
                            {c.status === 'active' ? t('vcp.common.active') : t('vcp.common.inactive')}
                          </span>
                        </td>
                        <td className="py-2.5 px-4 text-end">
                          <div className="flex justify-end gap-1.5">
                            <button
                              type="button"
                              disabled={isWriteBlocked}
                              onClick={() => {
                                setEditingClient(c);
                                setClCode(c.clientCode);
                                setClName(c.clientName);
                                setClCurrency(c.currency);
                                setClFrcMin(String(c.defaultFrcMinPpm));
                                setClFrcMax(String(c.defaultFrcMaxPpm));
                              }}
                              className="px-2 py-1 rounded border border-slate-700 text-slate-200 hover:bg-slate-800 text-[11px]"
                            >
                              {t('vcp.common.edit')}
                            </button>
                            <button
                              type="button"
                              disabled={isWriteBlocked || isLocked(`client-status:${c.clientId}`)}
                              onClick={() => void handleToggleClientStatus(c)}
                              className={`px-2 py-1 rounded border text-[11px] ${c.status === 'active' ? 'border-amber-700/80 text-amber-200 hover:bg-amber-950/40' : 'border-emerald-700/80 text-emerald-200 hover:bg-emerald-950/40'}`}
                            >
                              {c.status === 'active' ? t('vcp.common.deactivate') : t('vcp.common.activate')}
                            </button>
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </div>
      )}

      {/* TAB: Subcontractors Directory CRUD */}
      {tab === 'subcontractors' && (
        <div className="space-y-6">
          <section className="rounded-lg border border-slate-800 bg-[#0F172A] p-5 space-y-4 text-start">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="text-sm font-semibold text-slate-100">
                  {editingSub ? t('vcp.subs.editTitle') : t('vcp.subs.addTitle')}
                </h3>
                <p className="text-xs text-slate-400">{t('vcp.subs.subtitle')}</p>
              </div>
              {editingSub && (
                <button
                  type="button"
                  onClick={() => {
                    setEditingSub(null);
                    setSubCode('');
                    setSubName('');
                    setSubContact('');
                    setSubPhone('');
                    setSubTaxId('');
                  }}
                  className="px-2.5 py-1 rounded border border-slate-700 text-xs text-slate-300 hover:bg-slate-800"
                >
                  {t('common.cancel')}
                </button>
              )}
            </div>
            <form onSubmit={handleSubcontractorSubmit} className="grid grid-cols-1 md:grid-cols-12 gap-3 text-xs">
              <div className="md:col-span-2 space-y-1">
                <label className="text-slate-300 font-medium">{t('vcp.subs.code')}</label>
                <input
                  required
                  dir="ltr"
                  value={subCode}
                  onChange={(e) => setSubCode(e.target.value)}
                  placeholder="SUB-01"
                  className="w-full px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100 text-start"
                />
              </div>
              <div className="md:col-span-3 space-y-1">
                <label className="text-slate-300 font-medium">{t('vcp.subs.name')}</label>
                <input
                  required
                  value={subName}
                  onChange={(e) => setSubName(e.target.value)}
                  className="w-full px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
                />
              </div>
              <div className="md:col-span-2 space-y-1">
                <label className="text-slate-300 font-medium">{t('vcp.subs.contact')}</label>
                <input
                  value={subContact}
                  onChange={(e) => setSubContact(e.target.value)}
                  className="w-full px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
                />
              </div>
              <div className="md:col-span-2 space-y-1">
                <label className="text-slate-300 font-medium">{t('vcp.subs.phone')}</label>
                <input
                  dir="ltr"
                  value={subPhone}
                  onChange={(e) => setSubPhone(e.target.value)}
                  placeholder="+967-770-000000"
                  className="w-full px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100 text-start"
                />
              </div>
              <div className="md:col-span-1 space-y-1">
                <label className="text-slate-300 font-medium">{t('vcp.subs.taxId')}</label>
                <input
                  dir="ltr"
                  value={subTaxId}
                  onChange={(e) => setSubTaxId(e.target.value)}
                  className="w-full px-2 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100 text-start"
                />
              </div>
              <div className="md:col-span-2 flex items-end">
                <ActionButton
                  type="submit"
                  disabled={isWriteBlocked}
                  loading={isLocked('crud-subcontractor')}
                  className="w-full py-2 px-3 rounded font-medium text-white"
                  style={{ backgroundColor: 'var(--brand-primary)' }}
                >
                  <Plus className="w-3.5 h-3.5" aria-hidden="true" />
                  {editingSub ? t('common.save') : t('vcp.subs.addBtn')}
                </ActionButton>
              </div>
            </form>
          </section>

          <section className="rounded-lg border border-slate-800 bg-[#0F172A] overflow-hidden">
            <div className="px-5 py-4 border-b border-slate-800 text-start">
              <h3 className="text-sm font-semibold text-slate-100">
                {t('vcp.subs.title')} ({workspace.subcontractors.length})
              </h3>
            </div>
            {workspace.subcontractors.length === 0 ? (
              <div className="p-6 text-xs text-slate-400 text-start">{t('vcp.subs.empty')}</div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-start text-xs">
                  <thead className="bg-slate-900/70 text-slate-400 border-b border-slate-800">
                    <tr>
                      <th className="py-2.5 px-4 font-medium text-start">{t('vcp.subs.code')}</th>
                      <th className="py-2.5 px-4 font-medium text-start">{t('vcp.subs.name')}</th>
                      <th className="py-2.5 px-4 font-medium text-start">{t('vcp.subs.contact')}</th>
                      <th className="py-2.5 px-4 font-medium text-start">{t('vcp.subs.phone')}</th>
                      <th className="py-2.5 px-4 font-medium text-start">{t('vcp.common.status')}</th>
                      <th className="py-2.5 px-4 font-medium text-end">{t('vcp.common.actions')}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/80">
                    {workspace.subcontractors.map((s) => (
                      <tr key={s.subcontractorId} className="hover:bg-slate-800/30">
                        <td className="py-2.5 px-4 font-mono text-amber-300 dir-ltr text-start">{s.vendorCode}</td>
                        <td className="py-2.5 px-4 text-slate-100 font-medium">{s.vendorName}</td>
                        <td className="py-2.5 px-4 text-slate-300">{s.contactPerson || '—'}</td>
                        <td className="py-2.5 px-4 font-mono text-slate-400 dir-ltr text-start">{s.phone || '—'}</td>
                        <td className="py-2.5 px-4">
                          <span className={`px-2 py-0.5 rounded text-[10px] border ${s.status === 'active' ? 'bg-emerald-950/60 text-emerald-300 border-emerald-800/70' : 'bg-slate-800 text-slate-400 border-slate-700'}`}>
                            {s.status === 'active' ? t('vcp.common.active') : t('vcp.common.inactive')}
                          </span>
                        </td>
                        <td className="py-2.5 px-4 text-end">
                          <div className="flex justify-end gap-1.5">
                            <button
                              type="button"
                              disabled={isWriteBlocked}
                              onClick={() => {
                                setEditingSub(s);
                                setSubCode(s.vendorCode);
                                setSubName(s.vendorName);
                                setSubContact(s.contactPerson || '');
                                setSubPhone(s.phone || '');
                                setSubTaxId(s.taxId || '');
                              }}
                              className="px-2 py-1 rounded border border-slate-700 text-slate-200 hover:bg-slate-800 text-[11px]"
                            >
                              {t('vcp.common.edit')}
                            </button>
                            <button
                              type="button"
                              disabled={isWriteBlocked || isLocked(`sub-status:${s.subcontractorId}`)}
                              onClick={() => void handleToggleSubStatus(s)}
                              className={`px-2 py-1 rounded border text-[11px] ${s.status === 'active' ? 'border-amber-700/80 text-amber-200 hover:bg-amber-950/40' : 'border-emerald-700/80 text-emerald-200 hover:bg-emerald-950/40'}`}
                            >
                              {s.status === 'active' ? t('vcp.common.deactivate') : t('vcp.common.activate')}
                            </button>
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </div>
      )}

      {/* TAB: Beneficiaries / Health Facilities CRUD (Auto-Hydrates 365-Day Matrix & Rate Cards) */}
      {tab === 'beneficiaries' && (
        <div className="space-y-6">
          <section className="rounded-lg border border-slate-800 bg-[#0F172A] p-5 space-y-4 text-start">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="text-sm font-semibold text-slate-100">
                  {editingHf ? t('vcp.beneficiaries.editTitle') : t('vcp.beneficiaries.addTitle')}
                </h3>
                <p className="text-xs text-slate-400">{t('vcp.beneficiaries.subtitle')}</p>
              </div>
              {editingHf && (
                <button
                  type="button"
                  onClick={() => {
                    setEditingHf(null);
                    setHfCode('');
                    setHfName('');
                  }}
                  className="px-2.5 py-1 rounded border border-slate-700 text-xs text-slate-300 hover:bg-slate-800"
                >
                  {t('common.cancel')}
                </button>
              )}
            </div>
            <form onSubmit={handleBeneficiarySubmit} className="grid grid-cols-1 md:grid-cols-12 gap-3 text-xs">
              <div className="md:col-span-2 space-y-1">
                <label className="text-slate-300 font-medium">{t('vcp.beneficiaries.hfCode')}</label>
                <input
                  required
                  dir="ltr"
                  value={hfCode}
                  onChange={(e) => setHfCode(e.target.value)}
                  placeholder="HF-ADEN-05"
                  className="w-full px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100 text-start"
                />
              </div>
              <div className="md:col-span-4 space-y-1">
                <label className="text-slate-300 font-medium">{t('vcp.beneficiaries.hfName')}</label>
                <input
                  required
                  value={hfName}
                  onChange={(e) => setHfName(e.target.value)}
                  placeholder="Aden-Crater-Al-Jumhouria Hospital"
                  className="w-full px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
                />
              </div>
              <div className="md:col-span-3 space-y-1">
                <label className="text-slate-300 font-medium">{t('vcp.beneficiaries.client')}</label>
                <select
                  value={hfClientId}
                  onChange={(e) => setHfClientId(e.target.value)}
                  className="w-full px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
                >
                  {workspace.clients.map((c) => (
                    <option key={c.clientId} value={c.clientId}>
                      {c.clientCode} — {c.clientName}
                    </option>
                  ))}
                </select>
              </div>
              <div className="md:col-span-3 space-y-1">
                <label className="text-slate-300 font-medium">{t('vcp.beneficiaries.hubDest')}</label>
                <select
                  value={hfHubDest}
                  onChange={(e) => {
                    setHfHubDest(e.target.value);
                    const parts = e.target.value.split('|');
                    if (parts[1]) setHfGov(parts[1].trim());
                  }}
                  className="w-full px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
                >
                  {LTA_RATES_28.map((r) => {
                    const key = `${r.hubFo} | ${r.destination}`;
                    return (
                      <option key={r.id} value={key}>
                        {key}
                      </option>
                    );
                  })}
                </select>
              </div>
              <div className="md:col-span-2 space-y-1">
                <label className="text-slate-300 font-medium">{t('vcp.beneficiaries.governorate')}</label>
                <input
                  value={hfGov}
                  onChange={(e) => setHfGov(e.target.value)}
                  className="w-full px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
                />
              </div>
              <div className="md:col-span-2 space-y-1">
                <label className="text-slate-300 font-medium">{t('vcp.beneficiaries.district')}</label>
                <input
                  value={hfDistrict}
                  onChange={(e) => setHfDistrict(e.target.value)}
                  className="w-full px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
                />
              </div>
              <div className="md:col-span-2 space-y-1">
                <label className="text-slate-300 font-medium">{t('vcp.beneficiaries.monthlyLiters')}</label>
                <input
                  type="number"
                  min="0"
                  step="1000"
                  value={hfMonthlyLiters}
                  onChange={(e) => setHfMonthlyLiters(e.target.value)}
                  className="w-full px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
                />
              </div>
              <div className="md:col-span-2 space-y-1">
                <label className="text-slate-300 font-medium">{t('vcp.beneficiaries.durationMonths')}</label>
                <input
                  type="number"
                  min="1"
                  max="36"
                  value={hfDurationMonths}
                  onChange={(e) => setHfDurationMonths(e.target.value)}
                  className="w-full px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
                />
              </div>
              <div className="md:col-span-2 space-y-1">
                <label className="text-slate-300 font-medium">{t('vcp.beneficiaries.tankCapacity')}</label>
                <input
                  type="number"
                  min="0"
                  step="1000"
                  value={hfTankCapacity}
                  onChange={(e) => setHfTankCapacity(e.target.value)}
                  className="w-full px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
                />
              </div>
              <div className="md:col-span-2 space-y-1">
                <label className="text-slate-300 font-medium">{t('vcp.beneficiaries.focalName')}</label>
                <input
                  value={hfFocalName}
                  onChange={(e) => setHfFocalName(e.target.value)}
                  className="w-full px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
                />
              </div>
              <div className="md:col-span-3 space-y-1">
                <label className="text-slate-300 font-medium">{t('vcp.beneficiaries.focalPhone')}</label>
                <input
                  dir="ltr"
                  value={hfFocalPhone}
                  onChange={(e) => setHfFocalPhone(e.target.value)}
                  className="w-full px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100 text-start"
                />
              </div>
              <div className="md:col-span-4 space-y-1">
                <label className="text-slate-300 font-medium">{t('vcp.beneficiaries.focalEmail')}</label>
                <input
                  type="email"
                  dir="ltr"
                  value={hfFocalEmail}
                  onChange={(e) => setHfFocalEmail(e.target.value)}
                  className="w-full px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100 text-start"
                />
              </div>
              <div className="md:col-span-5 flex items-end justify-end">
                <ActionButton
                  type="submit"
                  disabled={isWriteBlocked}
                  loading={isLocked('crud-beneficiary')}
                  className="py-2 px-4 rounded font-medium text-white"
                  style={{ backgroundColor: 'var(--brand-primary)' }}
                >
                  <Plus className="w-3.5 h-3.5" aria-hidden="true" />
                  {editingHf ? t('common.save') : t('vcp.beneficiaries.addBtn')}
                </ActionButton>
              </div>
            </form>
          </section>

          <section className="rounded-lg border border-slate-800 bg-[#0F172A] overflow-hidden">
            <div className="px-5 py-4 border-b border-slate-800 text-start">
              <h3 className="text-sm font-semibold text-slate-100">
                {t('vcp.beneficiaries.title')} ({workspace.facilities.length})
              </h3>
            </div>
            {workspace.facilities.length === 0 ? (
              <div className="p-6 text-xs text-slate-400 text-start">{t('vcp.beneficiaries.empty')}</div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-start text-xs">
                  <thead className="bg-slate-900/70 text-slate-400 border-b border-slate-800">
                    <tr>
                      <th className="py-2.5 px-4 font-medium text-start">{t('vcp.beneficiaries.hfCode')}</th>
                      <th className="py-2.5 px-4 font-medium text-start">{t('vcp.beneficiaries.hfName')}</th>
                      <th className="py-2.5 px-4 font-medium text-start">{t('vcp.beneficiaries.hubDest')}</th>
                      <th className="py-2.5 px-4 font-medium text-start">{t('vcp.beneficiaries.monthlyLiters')}</th>
                      <th className="py-2.5 px-4 font-medium text-start">{t('vcp.common.status')}</th>
                      <th className="py-2.5 px-4 font-medium text-end">{t('vcp.common.actions')}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/80">
                    {workspace.facilities.map((f) => (
                      <tr key={f.id} className="hover:bg-slate-800/30">
                        <td className="py-2.5 px-4 font-mono text-sky-300 dir-ltr text-start">{f.facilityCode ?? `HF-${f.id}`}</td>
                        <td className="py-2.5 px-4 text-slate-100 font-medium">{f.name}</td>
                        <td className="py-2.5 px-4 text-slate-300">{f.hubFo} | {f.destination}</td>
                        <td className="py-2.5 px-4 tabular-nums text-slate-200">
                          {f.monthlyLiters.toLocaleString()} L × {f.durationMonths}
                        </td>
                        <td className="py-2.5 px-4">
                          <span className={`px-2 py-0.5 rounded text-[10px] border ${f.isActive ? 'bg-emerald-950/60 text-emerald-300 border-emerald-800/70' : 'bg-slate-800 text-slate-400 border-slate-700'}`}>
                            {f.isActive ? t('vcp.common.active') : t('vcp.common.inactive')}
                          </span>
                        </td>
                        <td className="py-2.5 px-4 text-end">
                          <div className="flex justify-end gap-1.5">
                            <button
                              type="button"
                              disabled={isWriteBlocked}
                              onClick={() => {
                                setEditingHf(f);
                                setHfCode(f.facilityCode ?? `HF-${f.id}`);
                                setHfName(f.name);
                                setHfClientId(f.clientId ?? workspace.clients[0]?.clientId ?? '');
                                setHfGov(f.governorate ?? f.destination);
                                setHfDistrict(f.district ?? '');
                                setHfHubDest(`${f.hubFo} | ${f.destination}`);
                                setHfMonthlyLiters(String(f.monthlyLiters));
                                setHfDurationMonths(String(f.durationMonths));
                              }}
                              className="px-2 py-1 rounded border border-slate-700 text-slate-200 hover:bg-slate-800 text-[11px]"
                            >
                              {t('vcp.common.edit')}
                            </button>
                            <button
                              type="button"
                              disabled={isWriteBlocked || isLocked(`hf-status:${f.id}`)}
                              onClick={() => void handleToggleHfStatus(f)}
                              className={`px-2 py-1 rounded border text-[11px] ${f.isActive ? 'border-amber-700/80 text-amber-200 hover:bg-amber-950/40' : 'border-emerald-700/80 text-emerald-200 hover:bg-emerald-950/40'}`}
                            >
                              {f.isActive ? t('vcp.common.deactivate') : t('vcp.common.activate')}
                            </button>
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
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

      {/* TAB: Sources & Lab Tests (Full CRUD + Client-Approval Gate) */}
      {tab === 'sources' && (
        <div className="space-y-6">
          <section className="rounded-lg border border-slate-800 bg-[#0F172A] p-5 space-y-4 text-start">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="text-sm font-semibold text-slate-100">
                  {editingSource ? t('vcp.sources.editTitle') : t('vcp.sources.addTitle')}
                </h3>
                <p className="text-xs text-slate-400">{t('vcp.sources.subtitle')}</p>
              </div>
              {editingSource && (
                <button
                  type="button"
                  onClick={() => {
                    setEditingSource(null);
                    setWsCode('');
                    setWsName('');
                  }}
                  className="px-2.5 py-1 rounded border border-slate-700 text-xs text-slate-300 hover:bg-slate-800"
                >
                  {t('common.cancel')}
                </button>
              )}
            </div>
            <form onSubmit={handleWaterSourceSubmit} className="grid grid-cols-1 md:grid-cols-12 gap-3 text-xs">
              <div className="md:col-span-2 space-y-1">
                <label className="text-slate-300 font-medium">{t('vcp.sources.code')}</label>
                <input
                  required
                  dir="ltr"
                  value={wsCode}
                  onChange={(e) => setWsCode(e.target.value)}
                  placeholder="WS-ADN-03"
                  className="w-full px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100 text-start"
                />
              </div>
              <div className="md:col-span-3 space-y-1">
                <label className="text-slate-300 font-medium">{t('vcp.sources.name')}</label>
                <input
                  required
                  value={wsName}
                  onChange={(e) => setWsName(e.target.value)}
                  className="w-full px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
                />
              </div>
              <div className="md:col-span-2 space-y-1">
                <label className="text-slate-300 font-medium">{t('vcp.sources.governorate')}</label>
                <input
                  required
                  value={wsGov}
                  onChange={(e) => setWsGov(e.target.value)}
                  className="w-full px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
                />
              </div>
              <div className="md:col-span-2 space-y-1">
                <label className="text-slate-300 font-medium">{t('vcp.sources.district')}</label>
                <input
                  value={wsDistrict}
                  onChange={(e) => setWsDistrict(e.target.value)}
                  className="w-full px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
                />
              </div>
              <div className="md:col-span-3 space-y-1">
                <label className="text-slate-300 font-medium">{t('vcp.sources.permit')}</label>
                <input
                  dir="ltr"
                  value={wsPermit}
                  onChange={(e) => setWsPermit(e.target.value)}
                  placeholder="NWRA-ADN-2026-09"
                  className="w-full px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100 text-start"
                />
              </div>
              <div className="md:col-span-2 space-y-1">
                <label className="text-slate-300 font-medium">{t('vcp.sources.capacity')}</label>
                <input
                  type="number"
                  min="0"
                  step="10"
                  value={wsCapacity}
                  onChange={(e) => setWsCapacity(e.target.value)}
                  className="w-full px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
                />
              </div>
              <div className="md:col-span-2 space-y-1">
                <label className="text-slate-300 font-medium">{t('vcp.sources.cost')}</label>
                <input
                  type="number"
                  min="0"
                  step="0.05"
                  value={wsCost}
                  onChange={(e) => setWsCost(e.target.value)}
                  className="w-full px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
                />
              </div>
              <div className="md:col-span-2 space-y-1">
                <label className="text-slate-300 font-medium">{t('vcp.sources.owner')}</label>
                <input
                  value={wsOwner}
                  onChange={(e) => setWsOwner(e.target.value)}
                  className="w-full px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
                />
              </div>
              <div className="md:col-span-2 space-y-1">
                <label className="text-slate-300 font-medium">{t('vcp.sources.ownerPhone')}</label>
                <input
                  dir="ltr"
                  value={wsOwnerPhone}
                  onChange={(e) => setWsOwnerPhone(e.target.value)}
                  className="w-full px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100 text-start"
                />
              </div>
              <div className="md:col-span-2 flex items-end pb-2">
                <label className="inline-flex items-center gap-2 text-slate-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={wsIsBackup}
                    onChange={(e) => setWsIsBackup(e.target.checked)}
                    className="rounded border-slate-600 bg-[#0B1120]"
                  />
                  <span>{t('vcp.sources.isBackup')}</span>
                </label>
              </div>
              <div className="md:col-span-2 flex items-end">
                <ActionButton
                  type="submit"
                  disabled={isWriteBlocked}
                  loading={isLocked('crud-water-source')}
                  className="w-full py-2 px-3 rounded font-medium text-white"
                  style={{ backgroundColor: 'var(--brand-primary)' }}
                >
                  <Plus className="w-3.5 h-3.5" aria-hidden="true" />
                  {editingSource ? t('common.save') : t('vcp.sources.addBtn')}
                </ActionButton>
              </div>
            </form>
            <div className="rounded-md border border-sky-800/60 bg-sky-950/30 px-3 py-2 text-[11px] text-sky-200 flex items-center gap-2">
              <ShieldCheck className="w-4 h-4 shrink-0 text-sky-400" aria-hidden="true" />
              <span>{t('vcp.sources.gateNote')}</span>
            </div>
          </section>

          <section className="rounded-lg border border-slate-800 bg-[#0F172A] overflow-hidden">
            <div className="px-5 py-4 border-b border-slate-800 text-start">
              <h3 className="text-sm font-semibold text-slate-100">{t('vcp.sources.title')}</h3>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-start text-xs">
                <thead className="bg-slate-900/70 text-slate-400 border-b border-slate-800">
                  <tr>
                    <th className="py-2.5 px-4 font-medium text-start">{t('vcp.sources.name')}</th>
                    <th className="py-2.5 px-4 font-medium text-start">{t('vcp.sources.governorate')}</th>
                    <th className="py-2.5 px-4 font-medium text-start">{t('vcp.sources.permit')}</th>
                    <th className="py-2.5 px-4 font-medium text-start">{t('vcp.sources.capacity')}</th>
                    <th className="py-2.5 px-4 font-medium text-start">{t('vcp.sources.cost')}</th>
                    <th className="py-2.5 px-4 font-medium text-start">{t('vcp.common.status')}</th>
                    <th className="py-2.5 px-4 font-medium text-end">{t('vcp.common.actions')}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/80">
                  {sources.map((s) => (
                    <tr key={s.id} className="hover:bg-slate-800/30">
                      <td className="py-2.5 px-4">
                        <div className="font-medium text-slate-100">{s.name}</div>
                        <div className="font-mono text-[11px] text-slate-500 dir-ltr text-start">{s.code}</div>
                      </td>
                      <td className="py-2.5 px-4 text-slate-300">{s.governorate}</td>
                      <td className="py-2.5 px-4 font-mono text-slate-400 dir-ltr text-start">{s.authorityApprovalNo ?? '—'}</td>
                      <td className="py-2.5 px-4 tabular-nums text-slate-200">{s.dailyCapacityM3}</td>
                      <td className="py-2.5 px-4 tabular-nums text-slate-200 dir-ltr text-start">${s.costPerM3Usd.toFixed(2)}</td>
                      <td className="py-2.5 px-4">
                        <span
                          className={`px-2 py-0.5 rounded text-[10px] border ${
                            s.approvalStatus === 'approved'
                              ? 'bg-emerald-950/60 text-emerald-300 border-emerald-800/70'
                              : s.approvalStatus === 'suspended'
                                ? 'bg-red-950/60 text-red-300 border-red-800/70'
                                : 'bg-amber-950/60 text-amber-300 border-amber-800/70'
                          }`}
                        >
                          {s.approvalStatus === 'approved'
                            ? t('vcp.common.approved')
                            : s.approvalStatus === 'suspended'
                              ? t('vcp.common.suspended')
                              : t('vcp.common.pendingTest')}
                        </span>
                      </td>
                      <td className="py-2.5 px-4 text-end">
                        <div className="flex justify-end gap-1.5">
                          <button
                            type="button"
                            disabled={isWriteBlocked}
                            onClick={() => {
                              setEditingSource(s);
                              setWsCode(s.code);
                              setWsName(s.name);
                              setWsGov(s.governorate);
                              setWsDistrict(s.district ?? '');
                              setWsPermit(s.authorityApprovalNo ?? '');
                              setWsCapacity(String(s.dailyCapacityM3));
                              setWsCost(String(s.costPerM3Usd));
                              setWsOwner(s.ownerName ?? '');
                              setWsOwnerPhone(s.ownerPhone ?? '');
                              setWsIsBackup(Boolean(s.isBackup));
                            }}
                            className="px-2 py-1 rounded border border-slate-700 text-slate-200 hover:bg-slate-800 text-[11px]"
                          >
                            {t('vcp.common.edit')}
                          </button>
                          {s.approvalStatus === 'suspended' ? (
                            <button
                              type="button"
                              disabled={isWriteBlocked}
                              onClick={() => onReactivateSource(s.id)}
                              className="px-2 py-1 rounded border border-emerald-700/80 text-emerald-200 hover:bg-emerald-950/40 text-[11px]"
                            >
                              {t('vcp.sources.retestBtn')}
                            </button>
                          ) : (
                            <button
                              type="button"
                              disabled={isWriteBlocked || isLocked(`suspend-source:${s.id}`)}
                              onClick={() => void handleSuspendSource(s)}
                              className="px-2 py-1 rounded border border-amber-700/80 text-amber-200 hover:bg-amber-950/40 text-[11px]"
                            >
                              {t('vcp.sources.suspendBtn')}
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        </div>
      )}

      {/* TAB: Dispatch & Fleet */}
      {tab === 'dispatch' && (
        <div className="space-y-6">
          <section className="rounded-lg border border-slate-800 bg-[#0F172A] p-5 space-y-4 text-start">
            <div>
              <h3 className="text-sm font-semibold text-slate-100">{t('vcp.dispatch.title')}</h3>
              <p className="text-xs text-slate-400">{t('vcp.dispatch.subtitle')}</p>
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
                {tankers.map((tnk) => (
                  <option key={tnk.id} value={tnk.id}>{tnk.plateNo} (F-01: {tnk.quarterlyF01Status})</option>
                ))}
              </select>
              <input
                placeholder={t('vcp.dispatch.driverPlaceholder')}
                value={dispDriverName}
                onChange={(e) => setDispDriverName(e.target.value)}
                className="px-2.5 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
              />
              <ActionButton
                type="submit"
                disabled={isWriteBlocked}
                loading={isLocked('dispatch-trip')}
                loadingLabel={t('vcp.dispatch.dispatching')}
                className="py-2 px-3 rounded font-medium text-white"
                style={{ backgroundColor: 'var(--brand-primary)' }}
              >
                <Plus className="w-3.5 h-3.5" aria-hidden="true" /> {t('vcp.dispatch.btn', { m3: String(Number(dispVolumeL) / 1000) })}
              </ActionButton>
            </form>
          </section>

          <section className="rounded-lg border border-slate-800 bg-[#0F172A] overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-start text-xs">
                <thead className="bg-slate-900/70 text-slate-400 border-b border-slate-800">
                  <tr>
                    <th className="py-2.5 px-4 font-medium text-start">{t('vcp.dispatch.col.waybill')}</th>
                    <th className="py-2.5 px-4 font-medium text-start">{t('vcp.dispatch.col.clientRef')}</th>
                    <th className="py-2.5 px-4 font-medium text-start">{t('vcp.dispatch.col.subJob')}</th>
                    <th className="py-2.5 px-4 font-medium text-start">{t('vcp.dispatch.col.source')}</th>
                    <th className="py-2.5 px-4 font-medium text-start">{t('vcp.dispatch.col.tanker')}</th>
                    <th className="py-2.5 px-4 font-medium text-start">{t('vcp.dispatch.col.status')}</th>
                    <th className="py-2.5 px-4 font-medium text-start">{t('vcp.dispatch.col.arap')}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/80">
                  {trips.map((tr: DispatchTrip) => (
                    <tr key={tr.id} className="hover:bg-slate-800/30">
                      <td className="py-2.5 px-4 font-mono text-slate-100 dir-ltr text-start">{tr.waybillNo}</td>
                      <td className="py-2.5 px-4 font-mono text-sky-300 dir-ltr text-start">{tr.clientWaybillRef ?? '—'}</td>
                      <td className="py-2.5 px-4 font-mono text-amber-300 dir-ltr text-start">{tr.subJobRef ?? '—'}</td>
                      <td className="py-2.5 px-4 text-slate-300">
                        {sources.find((s) => s.id === tr.sourceId)?.code ?? tr.sourceId}
                      </td>
                      <td className="py-2.5 px-4 font-mono text-slate-300 dir-ltr text-start">
                        {tankers.find((k) => k.id === tr.tankerId)?.plateNo ?? tr.tankerId}
                      </td>
                      <td className="py-2.5 px-4 text-slate-300">{tr.status.replace(/_/g, ' ')}</td>
                      <td className="py-2.5 px-4 font-mono text-[11px] text-slate-400 dir-ltr text-start">
                        {tr.clientInvoiceGreenLight ?? 'locked'} / {tr.subcontractorPayoutStatus ?? 'pending'}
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
        <section className="rounded-lg border border-slate-800 bg-[#0F172A] overflow-hidden text-start">
          <div className="px-5 py-4 border-b border-slate-800">
            <h3 className="text-sm font-semibold text-slate-100">{t('vcp.capa.title')}</h3>
          </div>
          <div className="divide-y divide-slate-800/80">
            {capas.length === 0 ? (
              <div className="p-8 text-center text-xs text-slate-500">{t('vcp.capa.empty')}</div>
            ) : (
              capas.map((c: CapaIncident) => (
                <div key={c.id} className="p-4 flex flex-wrap items-center justify-between gap-4 text-xs">
                  <div className="space-y-1 max-w-2xl">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono text-slate-200 dir-ltr">{c.id}</span>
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
                      {t('vcp.capa.closeBtn')}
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
            <div className="px-5 py-4 border-b border-slate-800 text-start space-y-1">
              <h3 className="text-sm font-semibold text-slate-100">{t('vcp.settlements.title')}</h3>
              <p className="text-[11px] text-slate-400">{t('vcp.settlements.glNote')}</p>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-start text-xs">
                <thead className="bg-slate-900/70 text-slate-400 border-b border-slate-800">
                  <tr>
                    <th className="py-2.5 px-4 font-medium text-start">{t('vcp.settlements.col.ref')}</th>
                    <th className="py-2.5 px-4 font-medium text-start">{t('vcp.settlements.col.ar')}</th>
                    <th className="py-2.5 px-4 font-medium text-start">{t('vcp.settlements.col.ap')}</th>
                    <th className="py-2.5 px-4 font-medium text-start">{t('vcp.settlements.col.margin')}</th>
                    <th className="py-2.5 px-4 font-medium text-start">{t('vcp.settlements.col.clientStatus')}</th>
                    <th className="py-2.5 px-4 font-medium text-start">{t('vcp.settlements.col.subPayout')}</th>
                    <th className="py-2.5 px-4 font-medium text-end">{t('vcp.common.actions')}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/80">
                  {settlements.map((s: SettlementLedgerEntry) => (
                    <tr key={s.id} className="hover:bg-slate-800/30">
                      <td className="py-2.5 px-4 font-mono text-slate-100 dir-ltr text-start">{s.referenceNo ?? s.id}</td>
                      <td className="py-2.5 px-4 tabular-nums text-sky-300 dir-ltr text-start">${s.clientAmountUsd.toFixed(2)}</td>
                      <td className="py-2.5 px-4 tabular-nums text-amber-300 dir-ltr text-start">${s.subcontractorAmountUsd.toFixed(2)}</td>
                      <td className="py-2.5 px-4 tabular-nums text-emerald-300 font-semibold dir-ltr text-start">${s.grossMarginUsd.toFixed(2)}</td>
                      <td className="py-2.5 px-4 uppercase text-[10px] text-slate-300">{s.clientInvoiceGreenLight}</td>
                      <td className="py-2.5 px-4 uppercase text-[10px] text-slate-300">{s.subcontractorPayoutStatus}</td>
                      <td className="py-2.5 px-4 text-end whitespace-nowrap">
                        <div className="flex justify-end gap-1.5">
                          {s.clientInvoiceGreenLight !== 'paid' && (
                            <button
                              type="button"
                              onClick={() => onSettleEntry(s.id, 'mark_client_paid')}
                              className="px-2 py-1 rounded border border-sky-700 text-sky-200 text-[10px]"
                            >
                              {t('vcp.settlements.markArPaid')}
                            </button>
                          )}
                          {s.subcontractorPayoutStatus !== 'paid' && (
                            <button
                              type="button"
                              onClick={() => onSettleEntry(s.id, 'mark_sub_paid')}
                              className="px-2 py-1 rounded border border-emerald-700 text-emerald-200 text-[10px]"
                            >
                              {t('vcp.settlements.markApPaid')}
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            {bankAccounts.map((b: BankAccount) => (
              <div key={b.id} className="rounded-lg border border-slate-800 bg-[#0F172A] p-4 space-y-1 text-xs text-start">
                <div className="text-[10px] uppercase tracking-wide text-slate-500">{b.ownerType}</div>
                <div className="font-semibold text-slate-100">{b.bankName}</div>
                <div className="text-slate-300">{b.accountName}</div>
                <div className="font-mono text-slate-400 dir-ltr text-start">{b.accountNumber} · {b.currency}</div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* TAB: Security Audit Log */}
      {tab === 'audit' && (
        <section className="rounded-lg border border-slate-800 bg-[#0F172A] overflow-hidden">
          <div className="px-5 py-4 border-b border-slate-800 flex items-center gap-2 text-start">
            <ShieldCheck className="w-4 h-4 text-emerald-400" aria-hidden="true" />
            <h3 className="text-sm font-semibold text-slate-100">{t('vcp.audit.title')}</h3>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-start text-xs">
              <thead className="bg-slate-900/70 text-slate-400 border-b border-slate-800">
                <tr>
                  <th className="py-2.5 px-4 font-medium text-start">{t('vcp.audit.col.time')}</th>
                  <th className="py-2.5 px-4 font-medium text-start">{t('vcp.audit.col.role')}</th>
                  <th className="py-2.5 px-4 font-medium text-start">{t('vcp.audit.col.action')}</th>
                  <th className="py-2.5 px-4 font-medium text-start">{t('vcp.audit.col.resource')}</th>
                  <th className="py-2.5 px-4 font-medium text-start">{t('vcp.audit.col.outcome')}</th>
                  <th className="py-2.5 px-4 font-medium text-start">{t('vcp.audit.col.reason')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/80">
                {auditLogs.map((log: AccessAuditLog) => (
                  <tr key={log.id} className="hover:bg-slate-800/30">
                    <td className="py-2.5 px-4 font-mono text-[11px] text-slate-400 whitespace-nowrap dir-ltr text-start">
                      {log.createdAt.slice(0, 16).replace('T', ' ')}
                    </td>
                    <td className="py-2.5 px-4 text-slate-300 whitespace-nowrap">{log.actorRole}</td>
                    <td className="py-2.5 px-4 font-mono text-slate-100 whitespace-nowrap dir-ltr text-start">{log.action}</td>
                    <td className="py-2.5 px-4 font-mono text-[11px] text-slate-400 whitespace-nowrap dir-ltr text-start">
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
      {/* TAB: Partner Registrations Queue */}
      {tab === 'registrations' && (
        <div className="space-y-4">
          <section className="rounded-lg border border-slate-800 bg-[#0F172A] p-5 space-y-4 text-start">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div className="space-y-1">
                <h3 className="text-sm font-semibold text-slate-100">{t('regQueue.title')}</h3>
                <p className="text-xs text-slate-400">{t('regQueue.subtitle')}</p>
              </div>
              <label className="inline-flex items-start gap-2.5 rounded-lg border border-slate-700 bg-[#0B1120] px-3.5 py-2.5 text-xs cursor-pointer max-w-md">
                <input
                  type="checkbox"
                  checked={autoApproveSelfReg}
                  disabled={isWriteBlocked || autoApproveSaving}
                  onChange={(e) => void handleToggleAutoApprove(e.target.checked)}
                  className="mt-0.5 rounded border-slate-600 bg-slate-900"
                />
                <span>
                  <span className="font-medium text-slate-100 block">{t('regQueue.autoApproveLabel')}</span>
                  <span className="text-[11px] text-slate-400">{t('regQueue.autoApproveDesc')}</span>
                </span>
              </label>
            </div>

            {regsLoading && partnerRegs.length === 0 ? (
              <div className="py-6 text-xs text-slate-400">{t('feedback.loadingWindow')}</div>
            ) : partnerRegs.length === 0 ? (
              <div className="rounded-lg border border-dashed border-slate-700 p-6 text-xs text-slate-400">
                {t('regQueue.empty')}
              </div>
            ) : (
              <div className="overflow-x-auto rounded-lg border border-slate-800">
                <table className="w-full text-start text-xs">
                  <thead className="bg-slate-900/70 text-slate-400 border-b border-slate-800">
                    <tr>
                      <th className="py-2.5 px-4 text-start">{t('regQueue.col.partner')}</th>
                      <th className="py-2.5 px-4 text-start">{t('regQueue.col.portal')}</th>
                      <th className="py-2.5 px-4 text-start">{t('regQueue.col.details')}</th>
                      <th className="py-2.5 px-4 text-start">{t('regQueue.col.status')}</th>
                      <th className="py-2.5 px-4 text-end">{t('regQueue.col.actions')}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/80">
                    {partnerRegs.map((item) => (
                      <tr key={`${item.party_type}-${item.party_id}`} className="hover:bg-slate-800/30">
                        <td className="py-3 px-4">
                          <div className="font-medium text-slate-100">
                            {item.code ? <span className="font-mono text-sky-300 me-1.5 dir-ltr">{item.code}</span> : null}
                            {item.name}
                          </div>
                          <div className="text-[11px] text-slate-400">
                            {item.admin_name ? `${item.admin_name} · ` : ''}
                            <span className="font-mono dir-ltr">{item.admin_email ?? '—'}</span>
                            {item.admin_phone ? <span className="ms-1.5 font-mono dir-ltr">{item.admin_phone}</span> : null}
                          </div>
                        </td>
                        <td className="py-3 px-4 whitespace-nowrap text-slate-200">
                          {t(`role.${item.portal_role}`)}
                        </td>
                        <td className="py-3 px-4 text-slate-300">
                          <div>{item.governorate || '—'}</div>
                          {item.detail ? <div className="text-[11px] text-slate-400">{item.detail}</div> : null}
                        </td>
                        <td className="py-3 px-4 whitespace-nowrap">
                          <span
                            className={`px-2 py-0.5 rounded text-[10px] border ${
                              item.onboarding_status === 'approved'
                                ? 'bg-emerald-950/60 border-emerald-800 text-emerald-300'
                                : item.onboarding_status === 'self_registered'
                                  ? 'bg-amber-950/60 border-amber-800 text-amber-200'
                                  : 'bg-red-950/60 border-red-800 text-red-300'
                            }`}
                          >
                            {t(`regQueue.status.${item.onboarding_status}`)}
                          </span>
                        </td>
                        <td className="py-3 px-4 text-end whitespace-nowrap">
                          <div className="inline-flex flex-wrap justify-end gap-1.5">
                            <button
                              type="button"
                              disabled={isWriteBlocked || reviewBusy}
                              onClick={() => {
                                setReviewTarget(item);
                                setLinkClientId(item.linked_client_id ?? workspace.clients[0]?.clientId ?? '');
                                setLinkContractId(item.linked_contract_id ?? workspace.contracts[0]?.contractId ?? '');
                                setLinkLtaRateId(item.linked_lta_rate_id ? String(item.linked_lta_rate_id) : '');
                                setLinkContractRef('');
                                setLinkPermitNo('');
                              }}
                              className="px-2.5 py-1 rounded border border-emerald-700/80 bg-emerald-950/40 text-emerald-200 hover:bg-emerald-900/60 text-[11px] font-medium"
                            >
                              {t('regQueue.btn.approveLink')}
                            </button>
                            {item.onboarding_status !== 'suspended' && (
                              <button
                                type="button"
                                disabled={isWriteBlocked || reviewBusy}
                                onClick={() => void handleReviewRegistration(item, 'suspend')}
                                className="px-2 py-1 rounded border border-amber-700/80 text-amber-200 hover:bg-amber-950/50 text-[11px]"
                              >
                                {t('regQueue.btn.suspend')}
                              </button>
                            )}
                            {item.onboarding_status !== 'rejected' && (
                              <button
                                type="button"
                                disabled={isWriteBlocked || reviewBusy}
                                onClick={() => void handleReviewRegistration(item, 'reject')}
                                className="px-2 py-1 rounded border border-red-800/80 text-red-200 hover:bg-red-950/50 text-[11px]"
                              >
                                {t('regQueue.btn.reject')}
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          {reviewTarget && (
            <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/75 p-4">
              <div className="w-full max-w-lg rounded-xl border border-slate-700 bg-[#0F172A] p-5 space-y-4 text-xs text-start">
                <div className="flex items-center justify-between border-b border-slate-800 pb-3">
                  <div>
                    <h4 className="text-sm font-semibold text-slate-100">{t('regQueue.modal.title')}</h4>
                    <p className="text-slate-400">
                      {reviewTarget.name} · {t(`role.${reviewTarget.portal_role}`)}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => setReviewTarget(null)}
                    className="p-1 text-slate-400 hover:text-white"
                    aria-label={t('common.close')}
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>

                {reviewTarget.party_type === 'beneficiary' && (
                  <div className="space-y-3">
                    <label className="block space-y-1">
                      <span className="text-slate-300 font-medium">{t('regQueue.modal.clientLink')}</span>
                      <select
                        value={linkClientId}
                        onChange={(e) => setLinkClientId(e.target.value)}
                        className="w-full px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
                      >
                        <option value="">—</option>
                        {workspace.clients.map((c) => (
                          <option key={c.clientId} value={c.clientId}>
                            {c.clientCode} — {c.clientName}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="block space-y-1">
                      <span className="text-slate-300 font-medium">{t('regQueue.modal.contractLink')}</span>
                      <select
                        value={linkContractId}
                        onChange={(e) => setLinkContractId(e.target.value)}
                        className="w-full px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
                      >
                        <option value="">—</option>
                        {workspace.contracts
                          .filter((c) => !linkClientId || c.clientId === linkClientId)
                          .map((c) => (
                            <option key={c.contractId} value={c.contractId}>
                              {c.contractRef} — {c.contractName}
                            </option>
                          ))}
                      </select>
                    </label>
                    <label className="block space-y-1">
                      <span className="text-slate-300 font-medium">{t('regQueue.modal.rateLink')}</span>
                      <select
                        value={linkLtaRateId}
                        onChange={(e) => setLinkLtaRateId(e.target.value)}
                        className="w-full px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
                      >
                        <option value="">—</option>
                        {LTA_RATES_28.map((r) => (
                          <option key={r.id} value={r.id}>
                            {r.hubFo} — {r.destination}
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>
                )}

                {reviewTarget.party_type === 'client' && (
                  <label className="block space-y-1">
                    <span className="text-slate-300 font-medium">{t('regQueue.modal.contractRef')}</span>
                    <input
                      dir="ltr"
                      value={linkContractRef}
                      onChange={(e) => setLinkContractRef(e.target.value)}
                      placeholder="LTA-2026-001"
                      className="w-full px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100 font-mono text-start"
                    />
                  </label>
                )}

                {reviewTarget.party_type === 'water_source' && (
                  <label className="block space-y-1">
                    <span className="text-slate-300 font-medium">{t('regQueue.modal.permitNo')}</span>
                    <input
                      dir="ltr"
                      value={linkPermitNo}
                      onChange={(e) => setLinkPermitNo(e.target.value)}
                      placeholder="NWRA-2026-001"
                      className="w-full px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100 font-mono text-start"
                    />
                  </label>
                )}

                <div className="flex justify-end gap-2 pt-2 border-t border-slate-800">
                  <button
                    type="button"
                    onClick={() => setReviewTarget(null)}
                    className="px-3.5 py-2 rounded border border-slate-700 text-slate-300 hover:text-white"
                  >
                    {t('common.cancel')}
                  </button>
                  <button
                    type="button"
                    disabled={reviewBusy}
                    onClick={() =>
                      void handleReviewRegistration(reviewTarget, 'approve', {
                        ...(linkClientId ? { client_id: linkClientId } : {}),
                        ...(linkContractId ? { contract_id: linkContractId } : {}),
                        ...(linkLtaRateId ? { lta_rate_id: Number(linkLtaRateId) } : {}),
                        ...(linkContractRef.trim() ? { contract_ref: linkContractRef.trim() } : {}),
                        ...(linkPermitNo.trim() ? { authority_approval_no: linkPermitNo.trim() } : {}),
                      })
                    }
                    className="px-4 py-2 rounded text-white font-medium disabled:opacity-50"
                    style={{ backgroundColor: 'var(--brand-primary)' }}
                  >
                    {t('regQueue.modal.confirm')}
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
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
      {/* TAB: Shared Self-Service Account Control */}
      {tab === 'account' && (
        <PortalAccountPanel
          session={session}
          activeRole="vendor_admin"
          orgName={workspace.branding.displayName}
          isWriteBlocked={isWriteBlocked}
          onSessionPatched={onSessionPatched}
        />
      )}
    </div>
  );
}
