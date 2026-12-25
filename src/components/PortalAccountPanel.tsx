import { FormEvent, useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  Building2,
  Check,
  CheckCircle2,
  Copy,
  History,
  KeyRound,
  Link2,
  Lock,
  LogOut,
  RefreshCw,
  ShieldCheck,
  ShieldOff,
  User,
  UserPlus,
  Users,
} from 'lucide-react';
import { useI18n } from '../i18n/I18nContext';
import {
  AuthenticatedSession,
  changePasswordOnBackend,
  disableTotpMfaOnBackend,
  fetchMyAuditLogsOnBackend,
  fetchOwnAuthProfileOnBackend,
  mapBackendInvite,
  mapBackendUser,
  revokeOwnOtherSessionsOnBackend,
  setupTotpMfaOnBackend,
  updateOwnAuthProfileOnBackend,
  verifyTotpMfaOnBackend,
} from '../services/authService';
import { AccessAuditLog, PortalInviteLink, TenantUser, WtsPortalRole } from '../types/erp';
import { evaluatePasswordStrength } from '../utils/userProfileAndAuth';
import { notifyWorkspaceMutated } from '../utils/workspaceSync';

interface PortalAccountPanelProps {
  session: AuthenticatedSession | null;
  activeRole: WtsPortalRole;
  orgName: string;
  isWriteBlocked?: boolean;
  onSessionPatched?: (patch: Partial<AuthenticatedSession>) => void;
  compact?: boolean;
}

type AccountSubTab = 'profile' | 'security' | 'team' | 'audit';

export function PortalAccountPanel({
  session,
  activeRole,
  orgName,
  isWriteBlocked = false,
  onSessionPatched,
  compact = false,
}: PortalAccountPanelProps) {
  const { t, dir, locale } = useI18n();
  const isAr = locale === 'ar';
  const [subTab, setSubTab] = useState<AccountSubTab>('profile');
  const [loadingProfile, setLoadingProfile] = useState(false);

  // Profile & Party State
  const [fullName, setFullName] = useState(session?.fullName ?? '');
  const [phone, setPhone] = useState(session?.phone ?? '');
  const [userOrgName, setUserOrgName] = useState(session?.orgName ?? orgName);
  const [partyName, setPartyName] = useState('');
  const [partyGov, setPartyGov] = useState('');
  const [partyDistrictOrHub, setPartyDistrictOrHub] = useState('');
  const [partyTruckCount, setPartyTruckCount] = useState('0');
  const [partyTaxId, setPartyTaxId] = useState('');
  const [partyBankName, setPartyBankName] = useState('');
  const [partyBankAccount, setPartyBankAccount] = useState('');
  const [partyPermitNo, setPartyPermitNo] = useState('');
  const [partyDailyCap, setPartyDailyCap] = useState('0');
  const [profileSaving, setProfileSaving] = useState(false);
  const [profileNotice, setProfileNotice] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  // Password, MFA & Sessions State
  const [currentPw, setCurrentPw] = useState('');
  const [newPw, setNewPw] = useState('');
  const [confirmPw, setConfirmPw] = useState('');
  const [signOutOthers, setSignOutOthers] = useState(true);
  const [pwSaving, setPwSaving] = useState(false);
  const [secNotice, setSecNotice] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const [mfaEnabled, setMfaEnabled] = useState(Boolean(session?.mfaEnabled));
  const [requireMfa] = useState(Boolean(session?.requireMfa));
  const [mfaSecret, setMfaSecret] = useState('');
  const [mfaUri, setMfaUri] = useState('');
  const [mfaCode, setMfaCode] = useState('');
  const [mfaDisablePw, setMfaDisablePw] = useState('');
  const [mfaBusy, setMfaBusy] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  // Party Team Management State (for is_party_admin, client_portal, or vendor_admin)
  const canManageTeam = Boolean(
    session?.isPartyAdmin || activeRole === 'client_portal' || activeRole === 'vendor_admin',
  );
  const [teamUsers, setTeamUsers] = useState<TenantUser[]>([]);
  const [teamInvites, setTeamInvites] = useState<PortalInviteLink[]>([]);
  const [teamLoading, setTeamLoading] = useState(false);
  const [teamNotice, setTeamNotice] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const [newMemberName, setNewMemberName] = useState('');
  const [newMemberEmail, setNewMemberEmail] = useState('');
  const [newMemberPhone, setNewMemberPhone] = useState('');
  const [inviteLabel, setInviteLabel] = useState('');
  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteTtlHours, setInviteTtlHours] = useState('72');
  const [latestTeamTempPw, setLatestTeamTempPw] = useState<{ email: string; password: string } | null>(null);
  const [latestTeamInvite, setLatestTeamInvite] = useState<PortalInviteLink | null>(null);

  // My Audit Activity
  const [auditLogs, setAuditLogs] = useState<AccessAuditLog[]>([]);
  const [auditLoading, setAuditLoading] = useState(false);

  const loadProfileAndScope = useCallback(async () => {
    setLoadingProfile(true);
    try {
      const res = await fetchOwnAuthProfileOnBackend();
      if (!res.ok) return;
      const u = res.user ?? {};
      const sc = res.scope ?? {};
      setFullName(String(u.full_name ?? session?.fullName ?? ''));
      setPhone(String(u.phone ?? session?.phone ?? ''));
      setUserOrgName(String(u.org_name ?? session?.orgName ?? orgName));
      setMfaEnabled(Boolean(u.mfa_enabled ?? session?.mfaEnabled ?? false));

      if (activeRole === 'client_portal' && sc.client && typeof sc.client === 'object') {
        const c = sc.client as Record<string, unknown>;
        setPartyName(String(c.client_name ?? ''));
        setPartyGov(String(c.governorate ?? ''));
        setPartyDistrictOrHub(String(c.hub_fo ?? ''));
      } else if (activeRole === 'subcontractor_portal' && sc.subcontractor && typeof sc.subcontractor === 'object') {
        const s = sc.subcontractor as Record<string, unknown>;
        setPartyName(String(s.vendor_name ?? ''));
        setPartyGov(String(s.governorate ?? ''));
        setPartyTruckCount(String(s.truck_count ?? 0));
        setPartyTaxId(String(s.tax_id ?? ''));
        const bd = (s.bank_details && typeof s.bank_details === 'object'
          ? (s.bank_details as Record<string, unknown>)
          : {}) as Record<string, unknown>;
        setPartyBankName(String(bd.bank_name ?? bd.bankName ?? ''));
        setPartyBankAccount(String(bd.account_number ?? bd.accountNumber ?? bd.iban ?? ''));
      } else if (activeRole === 'water_source_portal' && sc.water_source && typeof sc.water_source === 'object') {
        const ws = sc.water_source as Record<string, unknown>;
        setPartyName(String(ws.name ?? ''));
        setPartyGov(String(ws.governorate ?? ''));
        setPartyDistrictOrHub(String(ws.district ?? ''));
        setPartyPermitNo(String(ws.authority_approval_no ?? ''));
        setPartyDailyCap(String(ws.daily_capacity_m3 ?? 0));
      } else if (activeRole === 'beneficiary_portal' && sc.facility && typeof sc.facility === 'object') {
        const f = sc.facility as Record<string, unknown>;
        setPartyName(String(f.name ?? ''));
        setPartyGov(String(f.governorate ?? f.hub_fo ?? ''));
        setPartyDistrictOrHub(String(f.district ?? f.destination ?? ''));
      }
    } finally {
      setLoadingProfile(false);
    }
  }, [activeRole, orgName, session?.fullName, session?.mfaEnabled, session?.orgName, session?.phone]);

  const loadPartyTeam = useCallback(async () => {
    if (!canManageTeam) return;
    setTeamLoading(true);
    try {
      const opts: RequestInit = { credentials: 'include', headers: { Accept: 'application/json' } };
      const [uRes, iRes] = await Promise.all([
        fetch('/api/users', opts).catch(() => null),
        fetch('/api/invites', opts).catch(() => null),
      ]);
      if (uRes?.ok) {
        const data = (await uRes.json().catch(() => ({}))) as { users?: Array<Record<string, unknown>> };
        setTeamUsers((data.users ?? []).map((row) => mapBackendUser(row, userOrgName)));
      }
      if (iRes?.ok) {
        const data = (await iRes.json().catch(() => ({}))) as { invites?: Array<Record<string, unknown>> };
        setTeamInvites((data.invites ?? []).map((row) => mapBackendInvite(row)));
      }
    } finally {
      setTeamLoading(false);
    }
  }, [canManageTeam, userOrgName]);

  const loadMyAudit = useCallback(async () => {
    setAuditLoading(true);
    try {
      const res = await fetchMyAuditLogsOnBackend();
      if (res.ok) setAuditLogs(res.logs);
    } finally {
      setAuditLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadProfileAndScope();
  }, [loadProfileAndScope]);

  useEffect(() => {
    if (subTab === 'team' && canManageTeam) {
      void loadPartyTeam();
    } else if (subTab === 'audit') {
      void loadMyAudit();
    }
  }, [subTab, canManageTeam, loadPartyTeam, loadMyAudit]);

  function copyValue(val: string, key: string) {
    try {
      navigator.clipboard?.writeText(val);
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey((c) => (c === key ? null : c)), 1800);
    } catch {
      // ignore
    }
  }

  async function handleSaveProfile(e: FormEvent) {
    e.preventDefault();
    if (isWriteBlocked) return;
    setProfileNotice(null);
    setProfileSaving(true);
    try {
      const party: Record<string, unknown> = {};
      if (activeRole === 'client_portal') {
        party.client_name = partyName.trim() || userOrgName.trim();
        party.governorate = partyGov.trim();
        party.hub_fo = partyDistrictOrHub.trim();
        party.contact_phone = phone.trim();
      } else if (activeRole === 'subcontractor_portal') {
        party.vendor_name = partyName.trim() || userOrgName.trim();
        party.governorate = partyGov.trim();
        party.phone = phone.trim();
        party.truck_count = Math.max(0, Number(partyTruckCount) || 0);
        party.tax_id = partyTaxId.trim();
        party.bank_details = {
          bank_name: partyBankName.trim(),
          account_number: partyBankAccount.trim(),
        };
      } else if (activeRole === 'water_source_portal') {
        party.name = partyName.trim() || userOrgName.trim();
        party.governorate = partyGov.trim();
        party.district = partyDistrictOrHub.trim();
        party.owner_phone = phone.trim();
        party.authority_approval_no = partyPermitNo.trim();
        party.daily_capacity_m3 = Math.max(0, Number(partyDailyCap) || 0);
      } else if (activeRole === 'beneficiary_portal') {
        party.name = partyName.trim() || userOrgName.trim();
        party.governorate = partyGov.trim();
        party.district = partyDistrictOrHub.trim();
        party.focal_point_phone = phone.trim();
      }

      const res = await updateOwnAuthProfileOnBackend({
        full_name: fullName.trim(),
        phone: phone.trim(),
        org_name: userOrgName.trim(),
        ...(Object.keys(party).length > 0 ? { party } : {}),
      });
      if (!res.ok) {
        setProfileNotice({ kind: 'err', text: res.error ?? t('feedback.error') });
        return;
      }
      onSessionPatched?.({
        fullName: fullName.trim(),
        phone: phone.trim() || undefined,
        orgName: userOrgName.trim(),
      });
      notifyWorkspaceMutated(
        ['users', 'clients', 'subcontractors', 'water_sources', 'facilities', 'beneficiaries'],
        'PortalAccountPanel.profile',
      );
      setProfileNotice({ kind: 'ok', text: t('account.profileSaved') });
    } finally {
      setProfileSaving(false);
    }
  }

  async function handleChangePassword(e: FormEvent) {
    e.preventDefault();
    setSecNotice(null);
    if (!currentPw || !newPw) {
      setSecNotice({ kind: 'err', text: t('vendorLogin.errorRequired') });
      return;
    }
    if (newPw.length < 12 || !evaluatePasswordStrength(newPw).valid) {
      setSecNotice({ kind: 'err', text: t('portalAuth.passwordRulesHint') });
      return;
    }
    if (newPw !== confirmPw) {
      setSecNotice({ kind: 'err', text: t('portalAuth.passwordMismatch') });
      return;
    }
    setPwSaving(true);
    try {
      const res = await changePasswordOnBackend({
        currentPassword: currentPw,
        newPassword: newPw,
        signOutOtherDevices: signOutOthers,
      });
      if (!res.ok) {
        setSecNotice({ kind: 'err', text: res.error ?? t('feedback.error') });
        return;
      }
      setCurrentPw('');
      setNewPw('');
      setConfirmPw('');
      onSessionPatched?.({
        mustChangePassword: false,
        sessionVersion: res.sessionVersion ?? session?.sessionVersion,
      });
      setSecNotice({ kind: 'ok', text: t('account.changePwSuccess') });
    } finally {
      setPwSaving(false);
    }
  }

  async function handleStartMfa() {
    setSecNotice(null);
    setMfaBusy(true);
    try {
      const res = await setupTotpMfaOnBackend();
      if (!res.ok || !res.secret) {
        setSecNotice({ kind: 'err', text: res.error ?? t('feedback.error') });
        return;
      }
      setMfaSecret(res.secret);
      setMfaUri(res.otpauthUri ?? '');
    } finally {
      setMfaBusy(false);
    }
  }

  async function handleVerifyMfa(e: FormEvent) {
    e.preventDefault();
    setSecNotice(null);
    setMfaBusy(true);
    try {
      const res = await verifyTotpMfaOnBackend({ secret: mfaSecret, code: mfaCode });
      if (!res.ok) {
        setSecNotice({ kind: 'err', text: res.error ?? t('feedback.error') });
        return;
      }
      setMfaEnabled(true);
      setMfaSecret('');
      setMfaUri('');
      setMfaCode('');
      onSessionPatched?.({ mfaEnabled: true });
      setSecNotice({ kind: 'ok', text: t('auth.mfaStatusEnabled') });
    } finally {
      setMfaBusy(false);
    }
  }

  async function handleDisableMfa(e: FormEvent) {
    e.preventDefault();
    setSecNotice(null);
    setMfaBusy(true);
    try {
      const res = await disableTotpMfaOnBackend(mfaDisablePw);
      if (!res.ok) {
        setSecNotice({ kind: 'err', text: res.error ?? t('feedback.error') });
        return;
      }
      setMfaEnabled(false);
      setMfaDisablePw('');
      onSessionPatched?.({ mfaEnabled: false });
      setSecNotice({ kind: 'ok', text: t('auth.mfaStatusDisabled') });
    } finally {
      setMfaBusy(false);
    }
  }

  async function handleRevokeOtherSessions() {
    setSecNotice(null);
    const res = await revokeOwnOtherSessionsOnBackend();
    if (!res.ok) {
      setSecNotice({ kind: 'err', text: res.error ?? t('feedback.error') });
      return;
    }
    onSessionPatched?.({ sessionVersion: res.sessionVersion });
    setSecNotice({
      kind: 'ok',
      text: t('account.revokeSessionsSuccess', { ver: String(res.sessionVersion ?? '') }),
    });
  }

  async function handleCreateTeamMember(e: FormEvent) {
    e.preventDefault();
    if (isWriteBlocked || !session) return;
    setTeamNotice(null);
    setLatestTeamTempPw(null);
    const cleanEmail = newMemberEmail.trim().toLowerCase();
    if (!newMemberName.trim() || !cleanEmail) {
      setTeamNotice({ kind: 'err', text: t('vendorLogin.errorRequired') });
      return;
    }
    const body: Record<string, unknown> = {
      role: activeRole,
      full_name: newMemberName.trim(),
      email: cleanEmail,
      phone: newMemberPhone.trim() || undefined,
      org_name: userOrgName.trim() || orgName,
      generate_temp_password: true,
      must_change_password: true,
      client_id: session.clientId,
      subcontractor_id: session.subcontractorId,
      source_id: session.sourceId,
      beneficiary_id: session.beneficiaryId,
    };
    const res = await fetch('/api/users', {
      method: 'POST',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
      },
      body: JSON.stringify(body),
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      setTeamNotice({ kind: 'err', text: String(data.detail ?? t('feedback.error')) });
      return;
    }
    setNewMemberName('');
    setNewMemberEmail('');
    setNewMemberPhone('');
    if (data.temporary_password) {
      setLatestTeamTempPw({ email: cleanEmail, password: String(data.temporary_password) });
    }
    setTeamNotice({
      kind: 'ok',
      text: t('users.feedback.created', { role: t(`role.${activeRole}`), email: cleanEmail }),
    });
    notifyWorkspaceMutated(['users'], 'PortalAccountPanel.createTeamMember');
    void loadPartyTeam();
  }

  async function handleIssuePartyInvite(e: FormEvent) {
    e.preventDefault();
    if (isWriteBlocked || !session) return;
    setTeamNotice(null);
    setLatestTeamInvite(null);
    const targetRole = activeRole === 'vendor_admin' ? 'vendor_admin' : activeRole;
    const body: Record<string, unknown> = {
      portal_role: targetRole,
      label: inviteLabel.trim() || `${userOrgName} Team`,
      invite_email: inviteEmail.trim().toLowerCase() || undefined,
      ttl_hours: Number(inviteTtlHours) || 72,
      single_use: true,
      max_uses: 1,
      client_id: session.clientId,
      subcontractor_id: session.subcontractorId,
      source_id: session.sourceId,
      beneficiary_id: session.beneficiaryId,
    };
    const res = await fetch('/api/invites', {
      method: 'POST',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
      },
      body: JSON.stringify(body),
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      setTeamNotice({ kind: 'err', text: String(data.detail ?? t('feedback.error')) });
      return;
    }
    const mapped = mapBackendInvite(data);
    setLatestTeamInvite(mapped);
    setInviteLabel('');
    setInviteEmail('');
    setTeamNotice({ kind: 'ok', text: `${t('invites.newlyIssuedTitle')} — ${mapped.label}` });
    notifyWorkspaceMutated(['users'], 'PortalAccountPanel.createInvite');
    void loadPartyTeam();
  }

  async function handleTeamUserStatus(u: TenantUser, status: 'active' | 'deactivated') {
    setTeamNotice(null);
    const res = await fetch(`/api/users/${u.id}/status`, {
      method: 'PATCH',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
      },
      body: JSON.stringify({ status }),
    });
    const data = (await res.json().catch(() => ({}))) as { detail?: string };
    if (!res.ok) {
      setTeamNotice({ kind: 'err', text: data.detail ?? t('feedback.error') });
      return;
    }
    notifyWorkspaceMutated(['users'], 'PortalAccountPanel.userStatus');
    void loadPartyTeam();
  }

  async function handleTeamResetPassword(u: TenantUser) {
    setTeamNotice(null);
    setLatestTeamTempPw(null);
    const res = await fetch(`/api/users/${u.id}/reset-password`, {
      method: 'POST',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
      },
      body: JSON.stringify({ must_change_password: true }),
    });
    const data = (await res.json().catch(() => ({}))) as {
      detail?: string;
      temporary_password?: string;
    };
    if (!res.ok) {
      setTeamNotice({ kind: 'err', text: data.detail ?? t('feedback.error') });
      return;
    }
    if (data.temporary_password) {
      setLatestTeamTempPw({ email: u.email, password: data.temporary_password });
    }
    notifyWorkspaceMutated(['users'], 'PortalAccountPanel.resetPassword');
    void loadPartyTeam();
  }

  return (
    <section
      dir={dir}
      aria-label={t('account.title')}
      className={`rounded-xl border border-slate-800 bg-[#0F172A] ${compact ? 'p-4' : 'p-5 sm:p-6'} space-y-5 text-start`}
    >
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-4 border-b border-slate-800 pb-4">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <User className="w-4 h-4 text-sky-400" aria-hidden="true" />
            <h2 className="text-base sm:text-lg font-semibold text-slate-50">{t('account.title')}</h2>
            <span className="px-2 py-0.5 rounded bg-slate-800 border border-slate-700 text-[11px] text-sky-300">
              {t(`role.${activeRole}`)}
            </span>
          </div>
          <p className="text-xs text-slate-400">{t('account.subtitle')}</p>
        </div>

        <div className="flex flex-wrap items-center gap-1.5" role="tablist">
          {(
            [
              { id: 'profile' as const, label: t('account.tab.profile'), icon: Building2, show: true },
              { id: 'security' as const, label: t('account.tab.security'), icon: Lock, show: true },
              { id: 'team' as const, label: t('account.tab.team'), icon: Users, show: canManageTeam },
              { id: 'audit' as const, label: t('account.tab.audit'), icon: History, show: true },
            ] as const
          )
            .filter((item) => item.show)
            .map((item) => {
              const Icon = item.icon;
              return (
                <button
                  key={item.id}
                  type="button"
                  role="tab"
                  aria-selected={subTab === item.id}
                  onClick={() => setSubTab(item.id)}
                  className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-medium transition-colors ${
                    subTab === item.id
                      ? 'text-white'
                      : 'bg-[#0B1120] border border-slate-800 text-slate-300 hover:border-slate-600'
                  }`}
                  style={subTab === item.id ? { backgroundColor: 'var(--brand-primary)' } : undefined}
                >
                  <Icon className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>{item.label}</span>
                </button>
              );
            })}
        </div>
      </div>

      {session?.onboardingStatus === 'self_registered' && (
        <div
          role="status"
          className="rounded-lg border border-amber-800/70 bg-amber-950/35 px-4 py-3 text-xs text-amber-200 flex items-start gap-2.5"
        >
          <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-amber-400" aria-hidden="true" />
          <span>{t('account.onboardingPendingBanner')}</span>
        </div>
      )}

      {/* TAB 1: Profile & Organization */}
      {subTab === 'profile' && (
        <form onSubmit={handleSaveProfile} className="space-y-4 text-xs">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <label className="space-y-1">
              <span className="text-slate-300 font-medium">{t('account.fullName')}</span>
              <input
                required
                value={fullName}
                onChange={(e) => setFullName(e.target.value)}
                className="w-full px-3 py-2 rounded-md bg-[#0B1120] border border-slate-700 text-slate-100"
              />
            </label>
            <label className="space-y-1">
              <span className="text-slate-300 font-medium">{t('account.email')}</span>
              <input
                readOnly
                dir="ltr"
                value={session?.email ?? ''}
                className="w-full px-3 py-2 rounded-md bg-slate-900/70 border border-slate-800 text-slate-400 font-mono text-start"
              />
            </label>
            <label className="space-y-1">
              <span className="text-slate-300 font-medium">{t('account.phone')}</span>
              <input
                type="tel"
                dir="ltr"
                value={phone}
                onChange={(e) => setPhone(e.target.value)}
                placeholder={t('portalAuth.phonePlaceholder')}
                className="w-full px-3 py-2 rounded-md bg-[#0B1120] border border-slate-700 text-slate-100 font-mono text-start"
              />
            </label>
          </div>

          <div className="rounded-lg border border-slate-800 bg-[#0B1120]/70 p-4 space-y-3">
            <h3 className="text-xs font-semibold text-slate-200">{t('account.partySection')}</h3>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
              <label className="space-y-1">
                <span className="text-slate-300 font-medium">{t('account.orgName')}</span>
                <input
                  value={activeRole === 'vendor_admin' ? userOrgName : partyName || userOrgName}
                  onChange={(e) => {
                    setUserOrgName(e.target.value);
                    setPartyName(e.target.value);
                  }}
                  className="w-full px-3 py-2 rounded-md bg-[#0F172A] border border-slate-700 text-slate-100"
                />
              </label>

              {activeRole !== 'vendor_admin' && (
                <label className="space-y-1">
                  <span className="text-slate-300 font-medium">{t('account.governorate')}</span>
                  <input
                    value={partyGov}
                    onChange={(e) => setPartyGov(e.target.value)}
                    className="w-full px-3 py-2 rounded-md bg-[#0F172A] border border-slate-700 text-slate-100"
                  />
                </label>
              )}

              {(activeRole === 'client_portal' ||
                activeRole === 'water_source_portal' ||
                activeRole === 'beneficiary_portal') && (
                <label className="space-y-1">
                  <span className="text-slate-300 font-medium">{t('account.district')}</span>
                  <input
                    value={partyDistrictOrHub}
                    onChange={(e) => setPartyDistrictOrHub(e.target.value)}
                    className="w-full px-3 py-2 rounded-md bg-[#0F172A] border border-slate-700 text-slate-100"
                  />
                </label>
              )}

              {activeRole === 'subcontractor_portal' && (
                <>
                  <label className="space-y-1">
                    <span className="text-slate-300 font-medium">{t('account.truckCount')}</span>
                    <input
                      type="number"
                      min={0}
                      dir="ltr"
                      value={partyTruckCount}
                      onChange={(e) => setPartyTruckCount(e.target.value)}
                      className="w-full px-3 py-2 rounded-md bg-[#0F172A] border border-slate-700 text-slate-100 font-mono text-start"
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="text-slate-300 font-medium">{t('account.taxId')}</span>
                    <input
                      dir="ltr"
                      value={partyTaxId}
                      onChange={(e) => setPartyTaxId(e.target.value)}
                      className="w-full px-3 py-2 rounded-md bg-[#0F172A] border border-slate-700 text-slate-100 font-mono text-start"
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="text-slate-300 font-medium">{t('account.bankName')}</span>
                    <input
                      value={partyBankName}
                      onChange={(e) => setPartyBankName(e.target.value)}
                      className="w-full px-3 py-2 rounded-md bg-[#0F172A] border border-slate-700 text-slate-100"
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="text-slate-300 font-medium">{t('account.bankAccount')}</span>
                    <input
                      dir="ltr"
                      value={partyBankAccount}
                      onChange={(e) => setPartyBankAccount(e.target.value)}
                      className="w-full px-3 py-2 rounded-md bg-[#0F172A] border border-slate-700 text-slate-100 font-mono text-start"
                    />
                  </label>
                </>
              )}

              {activeRole === 'water_source_portal' && (
                <>
                  <label className="space-y-1">
                    <span className="text-slate-300 font-medium">{t('account.permitNo')}</span>
                    <input
                      dir="ltr"
                      value={partyPermitNo}
                      onChange={(e) => setPartyPermitNo(e.target.value)}
                      className="w-full px-3 py-2 rounded-md bg-[#0F172A] border border-slate-700 text-slate-100 font-mono text-start"
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="text-slate-300 font-medium">{t('account.dailyCap')}</span>
                    <input
                      type="number"
                      min={0}
                      step="10"
                      dir="ltr"
                      value={partyDailyCap}
                      onChange={(e) => setPartyDailyCap(e.target.value)}
                      className="w-full px-3 py-2 rounded-md bg-[#0F172A] border border-slate-700 text-slate-100 font-mono text-start"
                    />
                  </label>
                </>
              )}
            </div>
          </div>

          {profileNotice && (
            <p
              role={profileNotice.kind === 'err' ? 'alert' : 'status'}
              className={`rounded-md px-3 py-2 border ${
                profileNotice.kind === 'ok'
                  ? 'border-emerald-800/70 bg-emerald-950/40 text-emerald-200'
                  : 'border-red-900/70 bg-red-950/40 text-red-200'
              }`}
            >
              {profileNotice.text}
            </p>
          )}

          <button
            type="submit"
            disabled={profileSaving || loadingProfile || isWriteBlocked}
            className="inline-flex items-center gap-2 px-4 py-2 rounded-md text-xs font-medium text-white disabled:opacity-50"
            style={{ backgroundColor: 'var(--brand-primary)' }}
          >
            <CheckCircle2 className="w-4 h-4" aria-hidden="true" />
            <span>{profileSaving ? t('feedback.saving') : t('account.saveProfileBtn')}</span>
          </button>
        </form>
      )}

      {/* TAB 2: Password, MFA & Sessions */}
      {subTab === 'security' && (
        <div className="space-y-5 text-xs">
          {secNotice && (
            <p
              role={secNotice.kind === 'err' ? 'alert' : 'status'}
              className={`rounded-md px-3 py-2 border ${
                secNotice.kind === 'ok'
                  ? 'border-emerald-800/70 bg-emerald-950/40 text-emerald-200'
                  : 'border-red-900/70 bg-red-950/40 text-red-200'
              }`}
            >
              {secNotice.text}
            </p>
          )}

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            {/* Change Password */}
            <form
              onSubmit={handleChangePassword}
              className="rounded-lg border border-slate-800 bg-[#0B1120] p-4 space-y-3"
            >
              <h3 className="text-sm font-semibold text-slate-100 flex items-center gap-2">
                <KeyRound className="w-4 h-4 text-sky-400" aria-hidden="true" />
                <span>{t('account.changePwTitle')}</span>
              </h3>
              <input
                type="password"
                dir="ltr"
                required
                value={currentPw}
                onChange={(e) => setCurrentPw(e.target.value)}
                placeholder={t('account.currentPw')}
                className="w-full px-3 py-2 rounded bg-[#0F172A] border border-slate-700 text-slate-100 text-start"
              />
              <input
                type="password"
                dir="ltr"
                required
                minLength={12}
                value={newPw}
                onChange={(e) => setNewPw(e.target.value)}
                placeholder={t('account.newPw')}
                className="w-full px-3 py-2 rounded bg-[#0F172A] border border-slate-700 text-slate-100 text-start"
              />
              <input
                type="password"
                dir="ltr"
                required
                minLength={12}
                value={confirmPw}
                onChange={(e) => setConfirmPw(e.target.value)}
                placeholder={t('account.confirmPw')}
                className="w-full px-3 py-2 rounded bg-[#0F172A] border border-slate-700 text-slate-100 text-start"
              />
              <label className="inline-flex items-center gap-2 text-slate-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={signOutOthers}
                  onChange={(e) => setSignOutOthers(e.target.checked)}
                  className="rounded border-slate-600 bg-slate-900"
                />
                <span>{t('account.signOutOthers')}</span>
              </label>
              <div>
                <button
                  type="submit"
                  disabled={pwSaving}
                  className="px-4 py-2 rounded-md text-xs font-medium text-white disabled:opacity-50"
                  style={{ backgroundColor: 'var(--brand-primary)' }}
                >
                  {t('account.changePwBtn')}
                </button>
              </div>
            </form>

            {/* TOTP MFA + Revoke Other Sessions */}
            <div className="space-y-4">
              <div className="rounded-lg border border-slate-800 bg-[#0B1120] p-4 space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-sm font-semibold text-slate-100 flex items-center gap-2">
                    <ShieldCheck className="w-4 h-4 text-emerald-400" aria-hidden="true" />
                    <span>{t('auth.mfaSectionTitle')}</span>
                  </h3>
                  <span
                    className={`px-2 py-0.5 rounded text-[10px] border ${
                      mfaEnabled
                        ? 'bg-emerald-950/60 border-emerald-800 text-emerald-300'
                        : 'bg-slate-800 border-slate-700 text-slate-400'
                    }`}
                  >
                    {mfaEnabled ? t('users.badge.mfaOn') : t('users.badge.mfaOff')}
                  </span>
                </div>
                <p className="text-slate-400">
                  {mfaEnabled ? t('auth.mfaStatusEnabled') : t('auth.mfaStatusDisabled')}
                </p>
                {requireMfa && <p className="text-amber-300">{t('auth.mfaRequiredNotice')}</p>}

                {!mfaEnabled ? (
                  !mfaSecret ? (
                    <button
                      type="button"
                      disabled={mfaBusy}
                      onClick={() => void handleStartMfa()}
                      className="px-3.5 py-2 rounded-md border border-sky-700/80 bg-sky-950/40 text-sky-200 hover:bg-sky-900/50"
                    >
                      {t('auth.mfaStartSetup')}
                    </button>
                  ) : (
                    <form onSubmit={handleVerifyMfa} className="space-y-2.5">
                      <p className="text-[11px] text-slate-400">{t('auth.mfaScanHint')}</p>
                      {mfaUri && (
                        <code className="block p-2 rounded bg-slate-900 border border-slate-700 font-mono text-[10px] text-sky-300 break-all dir-ltr">
                          {mfaUri}
                        </code>
                      )}
                      <div className="flex flex-wrap items-center gap-2">
                        <code className="px-2.5 py-1 rounded bg-slate-900 border border-slate-700 font-mono text-xs text-emerald-300 dir-ltr">
                          {mfaSecret}
                        </code>
                        <button
                          type="button"
                          onClick={() => copyValue(mfaSecret, 'mfa-secret')}
                          className="inline-flex items-center gap-1 px-2 py-1 rounded border border-slate-700 text-slate-200"
                        >
                          {copiedKey === 'mfa-secret' ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
                          {t('auth.mfaCopySecret')}
                        </button>
                      </div>
                      <div className="flex gap-2">
                        <input
                          type="text"
                          inputMode="numeric"
                          maxLength={6}
                          dir="ltr"
                          required
                          value={mfaCode}
                          onChange={(e) => setMfaCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                          placeholder={t('portalSelector.mfaCodePlaceholder')}
                          className="flex-1 px-3 py-1.5 rounded bg-[#0F172A] border border-slate-700 text-slate-100 font-mono tabular-nums"
                        />
                        <button
                          type="submit"
                          disabled={mfaBusy || mfaCode.length !== 6}
                          className="px-3.5 py-1.5 rounded text-white font-medium disabled:opacity-50"
                          style={{ backgroundColor: 'var(--brand-primary)' }}
                        >
                          {t('auth.mfaVerifyBtn')}
                        </button>
                      </div>
                    </form>
                  )
                ) : (
                  !requireMfa && (
                    <form onSubmit={handleDisableMfa} className="flex flex-wrap gap-2">
                      <input
                        type="password"
                        dir="ltr"
                        required
                        value={mfaDisablePw}
                        onChange={(e) => setMfaDisablePw(e.target.value)}
                        placeholder={t('account.currentPw')}
                        className="flex-1 min-w-[160px] px-3 py-1.5 rounded bg-[#0F172A] border border-slate-700 text-slate-100 text-start"
                      />
                      <button
                        type="submit"
                        disabled={mfaBusy}
                        className="px-3 py-1.5 rounded border border-red-800/80 text-red-200 hover:bg-red-950/50"
                      >
                        {t('auth.mfaDisableBtn')}
                      </button>
                    </form>
                  )
                )}
              </div>

              <div className="rounded-lg border border-slate-800 bg-[#0B1120] p-4 space-y-2.5">
                <h3 className="text-sm font-semibold text-slate-100 flex items-center gap-2">
                  <LogOut className="w-4 h-4 text-rose-400" aria-hidden="true" />
                  <span>{t('account.sessionsTitle')}</span>
                </h3>
                <p className="text-slate-400">{t('account.sessionsDesc')}</p>
                <button
                  type="button"
                  onClick={() => void handleRevokeOtherSessions()}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-md border border-rose-800/80 bg-rose-950/40 text-rose-200 hover:bg-rose-950/70"
                >
                  <LogOut className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>{t('account.revokeSessionsBtn')}</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* TAB 3: Party Team Management (strictly own party scope) */}
      {subTab === 'team' && canManageTeam && (
        <div className="space-y-4 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-semibold text-slate-100">{t('account.teamTitle')}</h3>
              <p className="text-slate-400">{t('account.teamSubtitle')}</p>
            </div>
            <button
              type="button"
              onClick={() => void loadPartyTeam()}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded border border-slate-700 text-slate-300 hover:text-white"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${teamLoading ? 'animate-spin' : ''}`} />
              <span>{isAr ? 'تحديث' : 'Refresh'}</span>
            </button>
          </div>

          {teamNotice && (
            <p
              role={teamNotice.kind === 'err' ? 'alert' : 'status'}
              className={`rounded-md px-3 py-2 border ${
                teamNotice.kind === 'ok'
                  ? 'border-emerald-800/70 bg-emerald-950/40 text-emerald-200'
                  : 'border-red-900/70 bg-red-950/40 text-red-200'
              }`}
            >
              {teamNotice.text}
            </p>
          )}

          {latestTeamTempPw && (
            <div className="rounded-md border border-emerald-700/80 bg-emerald-950/35 p-3 space-y-1.5">
              <div className="font-semibold text-emerald-200">{t('users.tempPasswordBannerTitle')}</div>
              <div className="flex flex-wrap items-center gap-2">
                <code className="px-2.5 py-1 rounded bg-slate-950 border border-emerald-800 font-mono text-emerald-200 dir-ltr">
                  {latestTeamTempPw.email}: {latestTeamTempPw.password}
                </code>
                <button
                  type="button"
                  onClick={() => copyValue(latestTeamTempPw.password, 'team-pw')}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded border border-emerald-700 text-emerald-100"
                >
                  {copiedKey === 'team-pw' ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                  {t('users.copyPassword')}
                </button>
              </div>
            </div>
          )}

          {latestTeamInvite && latestTeamInvite.rawToken && (
            <div className="rounded-md border border-sky-700/80 bg-sky-950/30 p-3 space-y-1.5">
              <div className="font-semibold text-sky-200">{t('invites.newlyIssuedTitle')}</div>
              <div className="flex flex-wrap items-center gap-2">
                <code className="flex-1 min-w-[200px] truncate px-2.5 py-1 rounded bg-slate-950 border border-slate-800 font-mono text-[11px] text-emerald-300 dir-ltr">
                  {latestTeamInvite.queryInviteUrl ?? `${window.location.origin}/?invite=${encodeURIComponent(latestTeamInvite.rawToken)}`}
                </code>
                <button
                  type="button"
                  onClick={() =>
                    copyValue(
                      latestTeamInvite.queryInviteUrl ??
                        `${window.location.origin}/?invite=${encodeURIComponent(latestTeamInvite.rawToken!)}`,
                      'team-inv',
                    )
                  }
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded border border-emerald-700 text-emerald-200"
                >
                  {copiedKey === 'team-inv' ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                  {t('invites.copyQueryUrl')}
                </button>
              </div>
            </div>
          )}

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <form
              onSubmit={handleCreateTeamMember}
              className="rounded-lg border border-slate-800 bg-[#0B1120] p-4 space-y-2.5"
            >
              <h4 className="font-semibold text-slate-100 flex items-center gap-1.5">
                <UserPlus className="w-3.5 h-3.5 text-sky-400" />
                <span>{t('account.teamCreateTitle')}</span>
              </h4>
              <input
                required
                value={newMemberName}
                onChange={(e) => setNewMemberName(e.target.value)}
                placeholder={t('users.field.fullName')}
                className="w-full px-3 py-2 rounded bg-[#0F172A] border border-slate-700 text-slate-100"
              />
              <input
                type="email"
                dir="ltr"
                required
                value={newMemberEmail}
                onChange={(e) => setNewMemberEmail(e.target.value)}
                placeholder={t('users.field.emailPlaceholder')}
                className="w-full px-3 py-2 rounded bg-[#0F172A] border border-slate-700 text-slate-100 text-start"
              />
              <input
                type="tel"
                dir="ltr"
                value={newMemberPhone}
                onChange={(e) => setNewMemberPhone(e.target.value)}
                placeholder={t('portalAuth.phonePlaceholder')}
                className="w-full px-3 py-2 rounded bg-[#0F172A] border border-slate-700 text-slate-100 text-start"
              />
              <button
                type="submit"
                disabled={isWriteBlocked}
                className="px-3.5 py-2 rounded text-white font-medium disabled:opacity-50"
                style={{ backgroundColor: 'var(--brand-primary)' }}
              >
                {t('users.btn.createUser')}
              </button>
            </form>

            <form
              onSubmit={handleIssuePartyInvite}
              className="rounded-lg border border-slate-800 bg-[#0B1120] p-4 space-y-2.5"
            >
              <h4 className="font-semibold text-slate-100 flex items-center gap-1.5">
                <Link2 className="w-3.5 h-3.5 text-emerald-400" />
                <span>{t('account.teamInviteTitle')}</span>
              </h4>
              <input
                value={inviteLabel}
                onChange={(e) => setInviteLabel(e.target.value)}
                placeholder={t('invites.linkLabelPlaceholder')}
                className="w-full px-3 py-2 rounded bg-[#0F172A] border border-slate-700 text-slate-100"
              />
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                <input
                  type="email"
                  dir="ltr"
                  value={inviteEmail}
                  onChange={(e) => setInviteEmail(e.target.value)}
                  placeholder={t('invites.recipientEmail')}
                  className="sm:col-span-2 px-3 py-2 rounded bg-[#0F172A] border border-slate-700 text-slate-100 text-start"
                />
                <input
                  type="number"
                  min={1}
                  max={720}
                  dir="ltr"
                  value={inviteTtlHours}
                  onChange={(e) => setInviteTtlHours(e.target.value)}
                  className="px-3 py-2 rounded bg-[#0F172A] border border-slate-700 text-slate-100 font-mono text-start"
                />
              </div>
              <button
                type="submit"
                disabled={isWriteBlocked}
                className="px-3.5 py-2 rounded bg-slate-800 hover:bg-slate-700 border border-slate-600 text-white font-medium disabled:opacity-50"
              >
                {t('invites.generateBtn')}
              </button>
            </form>
          </div>

          <div className="rounded-lg border border-slate-800 overflow-x-auto">
            {teamUsers.length === 0 ? (
              <div className="p-4 text-slate-400">{t('account.teamEmpty')}</div>
            ) : (
              <table className="w-full text-start text-xs">
                <thead className="bg-slate-900/70 text-slate-400 border-b border-slate-800">
                  <tr>
                    <th className="py-2 px-3 text-start">{t('users.col.user')}</th>
                    <th className="py-2 px-3 text-start">{t('users.col.role')}</th>
                    <th className="py-2 px-3 text-start">{t('users.col.status')}</th>
                    <th className="py-2 px-3 text-end">{t('users.col.actions')}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800">
                  {teamUsers.map((u) => {
                    const isSelf = u.id === session?.userId;
                    const st = u.status ?? (u.isActive ? 'active' : 'suspended');
                    return (
                      <tr key={u.id}>
                        <td className="py-2 px-3">
                          <div className="font-medium text-slate-100">{u.fullName}</div>
                          <div className="font-mono text-[11px] text-slate-400 dir-ltr text-start">{u.email}</div>
                        </td>
                        <td className="py-2 px-3 text-slate-300">{t(`role.${u.canonicalRole ?? u.role}`)}</td>
                        <td className="py-2 px-3">
                          <span
                            className={`px-2 py-0.5 rounded text-[10px] border ${
                              st === 'active'
                                ? 'bg-emerald-950/60 border-emerald-800 text-emerald-300'
                                : 'bg-red-950/60 border-red-800 text-red-300'
                            }`}
                          >
                            {t(`users.status.${st}`)}
                          </span>
                        </td>
                        <td className="py-2 px-3 text-end whitespace-nowrap">
                          {!isSelf && (
                            <div className="inline-flex items-center gap-1.5">
                              <button
                                type="button"
                                onClick={() => void handleTeamResetPassword(u)}
                                className="inline-flex items-center gap-1 px-2 py-1 rounded border border-sky-800 text-sky-200 hover:bg-sky-950/50 text-[10px]"
                              >
                                <KeyRound className="w-3 h-3" />
                                {t('users.btn.resetPassword')}
                              </button>
                              <button
                                type="button"
                                onClick={() => void handleTeamUserStatus(u, st === 'active' ? 'deactivated' : 'active')}
                                className="inline-flex items-center gap-1 px-2 py-1 rounded border border-slate-700 text-slate-200 hover:bg-slate-800 text-[10px]"
                              >
                                <ShieldOff className="w-3 h-3" />
                                {st === 'active' ? t('users.btn.deactivate') : t('users.btn.activate')}
                              </button>
                            </div>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </div>

          {teamInvites.length > 0 && (
            <div className="text-[11px] text-slate-400">
              {t('invites.activeList')}: {teamInvites.filter((i) => i.status === 'active').length} / {teamInvites.length}
            </div>
          )}
        </div>
      )}

      {/* TAB 4: My Audit Activity */}
      {subTab === 'audit' && (
        <div className="space-y-3 text-xs">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-sm font-semibold text-slate-100">{t('account.auditTitle')}</h3>
            <button
              type="button"
              onClick={() => void loadMyAudit()}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded border border-slate-700 text-slate-300 hover:text-white"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${auditLoading ? 'animate-spin' : ''}`} />
              <span>{isAr ? 'تحديث' : 'Refresh'}</span>
            </button>
          </div>
          {auditLogs.length === 0 ? (
            <div className="p-4 rounded-lg border border-slate-800 bg-[#0B1120] text-slate-400">
              {t('account.auditEmpty')}
            </div>
          ) : (
            <div className="rounded-lg border border-slate-800 overflow-x-auto">
              <table className="w-full text-start text-xs">
                <thead className="bg-slate-900/70 text-slate-400 border-b border-slate-800">
                  <tr>
                    <th className="py-2 px-3 text-start">{isAr ? 'الوقت' : 'Timestamp'}</th>
                    <th className="py-2 px-3 text-start">{isAr ? 'الإجراء' : 'Action'}</th>
                    <th className="py-2 px-3 text-start">{isAr ? 'النتيجة' : 'Outcome'}</th>
                    <th className="py-2 px-3 text-start">{isAr ? 'التفاصيل' : 'Details'}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800">
                  {auditLogs.map((log) => (
                    <tr key={log.id}>
                      <td className="py-2 px-3 font-mono text-[11px] text-slate-400 whitespace-nowrap dir-ltr">
                        {(log.createdAt || '').slice(0, 19).replace('T', ' ')}
                      </td>
                      <td className="py-2 px-3 font-mono text-sky-300 dir-ltr">{log.action}</td>
                      <td className="py-2 px-3">
                        <span
                          className={`px-2 py-0.5 rounded text-[10px] border ${
                            log.outcome === 'allowed'
                              ? 'bg-emerald-950/60 border-emerald-800 text-emerald-300'
                              : 'bg-red-950/60 border-red-800 text-red-300'
                          }`}
                        >
                          {log.outcome}
                        </span>
                      </td>
                      <td className="py-2 px-3 text-slate-300">{log.reason ?? '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
