import { AccessAuditLog, InvitePortalRole, PortalInviteLink, TenantUser, TenantUserStatus, WtsPortalRole } from '../types/erp';
import { normalizeWtsRole } from '../utils/wtsFivePortal';
import { isPreviewModeAllowed } from '../utils/portalInvites';

export interface AuthenticatedSession {
  userId: string;
  email: string;
  fullName: string;
  phone?: string;
  role: WtsPortalRole;
  rawRole: string;
  tenantId?: string;
  tenantSlug: string;
  host?: string;
  orgName?: string;
  isPartyAdmin?: boolean;
  onboardingStatus?: 'self_registered' | 'approved' | 'suspended' | 'rejected';
  status?: TenantUserStatus;
  mustChangePassword?: boolean;
  mfaEnabled?: boolean;
  requireMfa?: boolean;
  sessionVersion?: number;
  vendorId?: string;
  clientId?: string;
  subcontractorId?: string;
  sourceId?: string;
  beneficiaryId?: number;
}

export type PortalAuthTab = 'login' | 'register' | 'invite' | 'forgot';

export interface PortalAuthCardMeta {
  role: WtsPortalRole;
  signInTitleKey: string;
  helperKey: string;
  allowSelfRegister: boolean;
  allowedTabs: Array<'login' | 'register' | 'invite'>;
}

export function getPortalAuthCardMeta(portal: WtsPortalRole): PortalAuthCardMeta {
  switch (portal) {
    case 'water_source_portal':
      return {
        role: 'water_source_portal',
        signInTitleKey: 'portalAuth.water_source.title',
        helperKey: 'portalAuth.water_source.helper',
        allowSelfRegister: true,
        allowedTabs: ['login', 'register', 'invite'],
      };
    case 'subcontractor_portal':
      return {
        role: 'subcontractor_portal',
        signInTitleKey: 'portalAuth.subcontractor.title',
        helperKey: 'portalAuth.subcontractor.helper',
        allowSelfRegister: true,
        allowedTabs: ['login', 'register', 'invite'],
      };
    case 'client_portal':
      return {
        role: 'client_portal',
        signInTitleKey: 'portalAuth.client.title',
        helperKey: 'portalAuth.client.helper',
        allowSelfRegister: true,
        allowedTabs: ['login', 'register', 'invite'],
      };
    case 'beneficiary_portal':
      return {
        role: 'beneficiary_portal',
        signInTitleKey: 'portalAuth.beneficiary.title',
        helperKey: 'portalAuth.beneficiary.helper',
        allowSelfRegister: true,
        allowedTabs: ['login', 'register', 'invite'],
      };
    case 'vendor_admin':
    default:
      return {
        role: 'vendor_admin',
        signInTitleKey: 'portalAuth.vendor.title',
        helperKey: 'portalAuth.vendor.helper',
        allowSelfRegister: false,
        allowedTabs: ['login', 'invite'],
      };
  }
}

export function resolveTabAfterPortalSwitch(
  nextPortal: WtsPortalRole,
  currentTab: PortalAuthTab,
): PortalAuthTab {
  if (nextPortal === 'vendor_admin' && currentTab === 'register') {
    return 'login';
  }
  return currentTab;
}

export function localizeAuthError(
  status: number,
  detail: string | undefined,
  locale: 'en' | 'ar' = 'en',
): string {
  const msg = String(detail || '').trim();
  const lower = msg.toLowerCase();
  const isAr = locale === 'ar';

  if (lower.includes('mfa verification code required')) {
    return isAr
      ? 'مطلوب إدخال رمز المصادقة الثنائية (MFA) المكوّن من 6 أرقام.'
      : 'A 6-digit MFA verification code is required for this account.';
  }
  if (lower.includes('invalid mfa') || lower.includes('invalid 6-digit mfa')) {
    return isAr
      ? 'رمز المصادقة الثنائية (MFA) غير صالح أو منتهي الصلاحية.'
      : 'Invalid or expired 6-digit MFA verification code.';
  }
  if (lower.includes('portal access denied') || lower.includes('portal subdomain mismatch')) {
    return isAr
      ? 'دور هذا الحساب لا يطابق البوابة المحددة. يرجى اختيار البوابة الصحيحة لحسابك.'
      : msg || 'Portal mismatch: your account role is not authorized for the selected portal.';
  }
  if (lower.includes('suspended') || lower.includes('deactivated')) {
    return isAr
      ? 'هذا الحساب موقوف أو معطّل. يرجى التواصل مع مسؤول مساحة العمل.'
      : msg || 'Account is suspended or deactivated. Contact your workspace administrator.';
  }
  if (lower.includes('already exists') || status === 409) {
    return isAr
      ? 'يوجد حساب مسجّل بهذا البريد الإلكتروني مسبقاً أو تعارض في البيانات.'
      : msg || 'Conflict: an account or record with these details already exists.';
  }
  if (lower.includes('revoked')) {
    return isAr
      ? 'تم إلغاء هذه الجلسة أو الرابط. يرجى تسجيل الدخول مجدداً أو طلب رابط جديد.'
      : msg || 'This session or link has been revoked.';
  }
  if (lower.includes('expired')) {
    return isAr
      ? 'انتهت صلاحية الجلسة أو الرابط. يرجى المحاولة مرة أخرى.'
      : msg || 'This session or link has expired.';
  }
  if (status === 401) {
    return isAr
      ? 'البريد الإلكتروني أو كلمة المرور غير صحيحة.'
      : msg || 'Invalid email or password.';
  }
  if (status === 403) {
    return isAr
      ? 'تم رفض الوصول: لا تملك صلاحية تنفيذ هذا الإجراء في هذه البوابة.'
      : msg || 'Access denied for this portal or scope.';
  }
  if (status >= 500) {
    return isAr
      ? 'حدث خطأ مؤقت في الخادم. يرجى المحاولة لاحقاً.'
      : 'Temporary server error while authenticating. Please try again.';
  }
  return msg || (isAr ? 'تعذر إكمال عملية المصادقة.' : 'Authentication request failed.');
}

export interface SessionCheckResult {
  authenticated: boolean;
  session: AuthenticatedSession | null;
  status: number;
}

export type LoginResult =
  | { ok: true; session: AuthenticatedSession }
  | { ok: false; error: string; status: number };

function getApiBase(): string {
  const env = (import.meta as unknown as { env?: Record<string, string | undefined> }).env;
  const raw = env?.VITE_API_BASE_URL ?? '';
  return raw ? raw.replace(/\/$/, '') : '';
}

/**
 * Returns true when strict backend authentication MUST be enforced before any
 * tenant dashboard, KPI, dispatch, settlement, or portal view can render.
 * Always true in production builds and on wts-ye.online / *.wts-ye.online hosts.
 */
export function isStrictAuthRequired(env?: {
  DEV?: boolean;
  VITE_APP_ENV?: string;
  VITE_ALLOW_PREVIEW_HOSTS?: string;
  VITE_ALLOWED_PREVIEW_HOSTS?: string;
  hostname?: string;
}): boolean {
  const metaEnv = (import.meta as unknown as {
    env?: {
      DEV?: boolean;
      VITE_APP_ENV?: string;
      VITE_ALLOW_PREVIEW_HOSTS?: string;
      VITE_ALLOWED_PREVIEW_HOSTS?: string;
    };
  }).env;

  const dev = env?.DEV ?? Boolean(metaEnv?.DEV);
  const appEnv = (env?.VITE_APP_ENV ?? metaEnv?.VITE_APP_ENV ?? '').trim().toLowerCase();
  const hostname =
    env?.hostname ?? (typeof window !== 'undefined' ? window.location.hostname : '');

  if (!dev || appEnv === 'production') {
    return true;
  }

  return !isPreviewModeAllowed({
    DEV: dev,
    VITE_APP_ENV: appEnv,
    VITE_ALLOW_PREVIEW_HOSTS: env?.VITE_ALLOW_PREVIEW_HOSTS ?? metaEnv?.VITE_ALLOW_PREVIEW_HOSTS,
    VITE_ALLOWED_PREVIEW_HOSTS:
      env?.VITE_ALLOWED_PREVIEW_HOSTS ?? metaEnv?.VITE_ALLOWED_PREVIEW_HOSTS,
    hostname,
  });
}

function parseUserPayload(rawUser: Record<string, unknown> | undefined): AuthenticatedSession | null {
  if (!rawUser || typeof rawUser !== 'object') return null;

  const rawRole = String(rawUser.canonical_role ?? rawUser.role ?? '').trim();
  const normalizedRole = normalizeWtsRole(rawRole);
  if (!normalizedRole) return null;

  const userId = String(rawUser.sub ?? rawUser.id ?? '').trim();
  const email = String(rawUser.email ?? '').trim().toLowerCase();
  const tenantSlug = String(rawUser.tenant_slug ?? '').trim().toLowerCase();
  if (!userId || !tenantSlug) return null;

  const rawBeneficiary = rawUser.beneficiary_id;
  const parsedBeneficiary =
    rawBeneficiary !== undefined && rawBeneficiary !== null && String(rawBeneficiary).trim() !== ''
      ? Number(rawBeneficiary)
      : undefined;

  return {
    userId,
    email,
    fullName: String(rawUser.full_name ?? email ?? normalizedRole).trim(),
    phone: rawUser.phone ? String(rawUser.phone) : undefined,
    role: normalizedRole,
    rawRole: String(rawUser.role ?? normalizedRole),
    tenantId: rawUser.tenant_id ? String(rawUser.tenant_id) : undefined,
    tenantSlug,
    host: rawUser.host ? String(rawUser.host).toLowerCase() : undefined,
    orgName: rawUser.org_name ? String(rawUser.org_name) : undefined,
    isPartyAdmin: Boolean(rawUser.is_party_admin ?? false),
    onboardingStatus: rawUser.onboarding_status
      ? (String(rawUser.onboarding_status) as AuthenticatedSession['onboardingStatus'])
      : undefined,
    status: (rawUser.status ? String(rawUser.status) : 'active') as TenantUserStatus,
    mustChangePassword: Boolean(rawUser.must_change_password ?? false),
    mfaEnabled: Boolean(rawUser.mfa_enabled ?? false),
    requireMfa: Boolean(rawUser.require_mfa ?? false),
    sessionVersion: rawUser.session_version !== undefined ? Number(rawUser.session_version) : 1,
    vendorId: rawUser.vendor_id ? String(rawUser.vendor_id) : undefined,
    clientId: rawUser.client_id ? String(rawUser.client_id) : undefined,
    subcontractorId: rawUser.subcontractor_id ? String(rawUser.subcontractor_id) : undefined,
    sourceId: rawUser.source_id ? String(rawUser.source_id) : undefined,
    beneficiaryId: Number.isFinite(parsedBeneficiary) ? parsedBeneficiary : undefined,
  };
}

export function mapBackendUser(u: Record<string, unknown>, fallbackOrgName = ''): TenantUser {
  const isActive = Boolean(u.is_active ?? true);
  const rawStatus = String(u.status ?? '').toLowerCase();
  const status: TenantUserStatus =
    rawStatus === 'suspended' || rawStatus === 'deactivated' || rawStatus === 'active'
      ? rawStatus
      : isActive
        ? 'active'
        : 'suspended';
  return {
    id: String(u.id ?? ''),
    email: String(u.email ?? ''),
    fullName: String(u.full_name ?? u.email ?? ''),
    role: (normalizeWtsRole(String(u.canonical_role ?? u.role ?? 'vendor_admin')) ?? 'vendor_admin') as WtsPortalRole,
    orgName: String(u.org_name ?? fallbackOrgName),
    phone: u.phone ? String(u.phone) : undefined,
    isPartyAdmin: Boolean(u.is_party_admin ?? false),
    onboardingStatus: u.onboarding_status
      ? (String(u.onboarding_status) as TenantUser['onboardingStatus'])
      : undefined,
    vendorId: u.vendor_id ? String(u.vendor_id) : undefined,
    clientId: u.client_id ? String(u.client_id) : undefined,
    subcontractorId: u.subcontractor_id ? String(u.subcontractor_id) : undefined,
    sourceId: u.source_id ? String(u.source_id) : undefined,
    beneficiaryId: u.beneficiary_id !== undefined && u.beneficiary_id !== null ? Number(u.beneficiary_id) : undefined,
    createdByUserId: u.created_by_user_id ? String(u.created_by_user_id) : undefined,
    isActive,
    status,
    mustChangePassword: Boolean(u.must_change_password ?? false),
    requireMfa: Boolean(u.require_mfa ?? false),
    mfaEnabled: Boolean(u.mfa_enabled ?? false),
    mfaEnrolledAt: u.mfa_enrolled_at ? String(u.mfa_enrolled_at) : undefined,
    sessionVersion: u.session_version !== undefined ? Number(u.session_version) : 1,
    passwordSetAt: u.password_set_at ? String(u.password_set_at) : undefined,
    lastLoginAt: u.last_login_at ? String(u.last_login_at) : undefined,
    invitedByLinkId: u.invited_by_link_id ? String(u.invited_by_link_id) : undefined,
    scopeLabel: u.scope_label ? String(u.scope_label) : undefined,
    createdAt: String(u.created_at ?? ''),
  };
}

export function mapBackendInvite(raw: Record<string, unknown>, origin?: string): PortalInviteLink {
  const portalRole = String(raw.portal_role ?? raw.portalRole ?? 'client_portal') as InvitePortalRole;
  const rawToken = raw.invite_token
    ? String(raw.invite_token)
    : raw.rawToken
      ? String(raw.rawToken)
      : undefined;
  const targetHost = String(raw.target_host ?? raw.targetHost ?? '');
  const invitePath = raw.invite_path
    ? String(raw.invite_path)
    : rawToken
      ? `/invite/${portalRole}/${rawToken}`
      : '';
  const inviteUrl = raw.invite_url
    ? String(raw.invite_url)
    : targetHost && invitePath
      ? `https://${targetHost}${invitePath}`
      : '';
  const computedOrigin =
    origin || (typeof window !== 'undefined' && window.location?.origin ? window.location.origin : '');
  const queryInviteUrl = raw.query_invite_url
    ? String(raw.query_invite_url)
    : rawToken && computedOrigin
      ? `${computedOrigin}/?invite=${encodeURIComponent(rawToken)}`
      : rawToken
        ? `/?invite=${encodeURIComponent(rawToken)}`
        : undefined;
  return {
    id: String(raw.id ?? ''),
    tenantId: String(raw.tenant_id ?? raw.tenantId ?? ''),
    portalRole,
    tokenHash: String(raw.token_hash ?? raw.tokenHash ?? ''),
    rawToken,
    label: String(raw.label ?? portalRole),
    targetHost,
    inviteUrl,
    queryInviteUrl,
    invitePath,
    previewPath: rawToken ? `/?invite=${encodeURIComponent(rawToken)}` : '',
    partyLabel: raw.party_label ? String(raw.party_label) : undefined,
    inviteEmail: raw.invite_email ? String(raw.invite_email) : raw.inviteEmail ? String(raw.inviteEmail) : undefined,
    emailDomain: raw.email_domain ? String(raw.email_domain) : raw.emailDomain ? String(raw.emailDomain) : undefined,
    requireMfa: Boolean(raw.require_mfa ?? raw.requireMfa ?? false),
    resendCount: Number(raw.resend_count ?? raw.resendCount ?? 0),
    lastSentAt: raw.last_sent_at ? String(raw.last_sent_at) : undefined,
    clientId: raw.client_id ? String(raw.client_id) : raw.clientId ? String(raw.clientId) : undefined,
    subcontractorId: raw.subcontractor_id
      ? String(raw.subcontractor_id)
      : raw.subcontractorId
        ? String(raw.subcontractorId)
        : undefined,
    sourceId: raw.source_id ? String(raw.source_id) : raw.sourceId ? String(raw.sourceId) : undefined,
    beneficiaryId:
      raw.beneficiary_id !== undefined && raw.beneficiary_id !== null
        ? Number(raw.beneficiary_id)
        : raw.beneficiaryId !== undefined
          ? Number(raw.beneficiaryId)
          : undefined,
    singleUse: Boolean(raw.single_use ?? raw.singleUse ?? true),
    maxUses: Number(raw.max_uses ?? raw.maxUses ?? 1),
    useCount: Number(raw.use_count ?? raw.useCount ?? 0),
    status: String(raw.status ?? 'active') as PortalInviteLink['status'],
    expiresAt: String(raw.expires_at ?? raw.expiresAt ?? ''),
    redeemedAt: raw.redeemed_at ? String(raw.redeemed_at) : undefined,
    revokedAt: raw.revoked_at ? String(raw.revoked_at) : undefined,
    createdByRole: (normalizeWtsRole(String(raw.created_by_role ?? raw.createdByRole ?? 'vendor_admin')) ??
      'vendor_admin') as WtsPortalRole,
    createdAt: String(raw.created_at ?? raw.createdAt ?? ''),
  };
}

export function mapBackendAuditLog(raw: Record<string, unknown>): AccessAuditLog {
  return {
    id: String(raw.id ?? ''),
    tenantId: String(raw.tenant_id ?? ''),
    actorUserId: raw.actor_user_id ? String(raw.actor_user_id) : undefined,
    actorRole: (String(raw.actor_role ?? 'vendor_admin') as AccessAuditLog['actorRole']),
    action: String(raw.action ?? ''),
    resourceType: String(raw.resource_type ?? ''),
    resourceId: raw.resource_id ? String(raw.resource_id) : undefined,
    targetRole: raw.target_role ? String(raw.target_role) : undefined,
    outcome: raw.outcome === 'denied' ? 'denied' : 'allowed',
    reason: raw.reason ? String(raw.reason) : undefined,
    ipAddress: raw.ip_address ? String(raw.ip_address) : undefined,
    createdAt: String(raw.created_at ?? ''),
  };
}

export async function fetchCurrentSession(expectedSlug?: string): Promise<SessionCheckResult> {
  try {
    const res = await fetch(`${getApiBase()}/api/auth/me`, {
      method: 'GET',
      credentials: 'include',
      headers: {
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(5000),
    });

    if (!res.ok) {
      return { authenticated: false, session: null, status: res.status };
    }

    const contentType = res.headers.get('content-type') || '';
    if (!contentType.includes('application/json')) {
      return { authenticated: false, session: null, status: 500 };
    }

    const data = (await res.json()) as { user?: Record<string, unknown> };
    const session = parseUserPayload(data.user);
    if (!session) {
      return { authenticated: false, session: null, status: 401 };
    }

    if (expectedSlug && session.tenantSlug !== expectedSlug.trim().toLowerCase()) {
      return { authenticated: false, session: null, status: 403 };
    }

    return { authenticated: true, session, status: 200 };
  } catch {
    return { authenticated: false, session: null, status: 0 };
  }
}

export async function loginWithCredentials(params: {
  email: string;
  password: string;
  mfaCode?: string;
  selectedPortal?: WtsPortalRole;
  expectedSlug?: string;
}): Promise<LoginResult> {
  const email = params.email.trim().toLowerCase();
  const password = params.password;

  if (!email || !password) {
    return { ok: false, error: 'Email and password are required.', status: 400 };
  }

  try {
    const res = await fetch(`${getApiBase()}/api/auth/login`, {
      method: 'POST',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
      },
      body: JSON.stringify({
        email,
        password,
        mfa_code: params.mfaCode?.trim() || undefined,
        selected_portal: params.selectedPortal || undefined,
      }),
      signal: AbortSignal.timeout(8000),
    });

    const contentType = res.headers.get('content-type') || '';
    const data = contentType.includes('application/json')
      ? ((await res.json()) as { detail?: string; user?: Record<string, unknown> })
      : {};

    if (!res.ok) {
      return {
        ok: false,
        error: data.detail || (res.status === 401 ? 'Invalid email or password.' : 'Sign-in failed.'),
        status: res.status,
      };
    }

    const session = parseUserPayload(data.user);
    if (!session) {
      return { ok: false, error: 'Invalid session response from server.', status: 500 };
    }

    if (params.expectedSlug && session.tenantSlug !== params.expectedSlug.trim().toLowerCase()) {
      await logoutSession();
      return {
        ok: false,
        error: 'Cross-tenant session mismatch. Please sign in on your assigned subdomain.',
        status: 403,
      };
    }

    return { ok: true, session };
  } catch {
    return {
      ok: false,
      error: 'Unable to reach authentication server. Please try again.',
      status: 0,
    };
  }
}

export async function redeemInviteOnBackend(params: {
  portalRole: string;
  token: string;
  expectedSlug?: string;
}): Promise<LoginResult> {
  try {
    const res = await fetch(`${getApiBase()}/api/invites/redeem`, {
      method: 'POST',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
      },
      body: JSON.stringify({
        portal_role: params.portalRole,
        token: params.token,
      }),
      signal: AbortSignal.timeout(8000),
    });

    const contentType = res.headers.get('content-type') || '';
    const data = contentType.includes('application/json')
      ? ((await res.json()) as {
          detail?: string;
          user?: Record<string, unknown>;
          invite?: Record<string, unknown>;
        })
      : {};

    if (!res.ok) {
      return {
        ok: false,
        error: data.detail || 'Portal invite link is invalid or expired.',
        status: res.status,
      };
    }

    // Re-verify the newly issued HttpOnly cookie via /api/auth/me to guarantee valid session state
    const checked = await fetchCurrentSession(params.expectedSlug);
    if (checked.authenticated && checked.session) {
      return { ok: true, session: checked.session };
    }

    const session = parseUserPayload(data.user);
    if (!session) {
      return { ok: false, error: 'Invite redeemed but session could not be verified.', status: 401 };
    }
    return { ok: true, session };
  } catch {
    return { ok: false, error: 'Unable to verify invite link with server.', status: 0 };
  }
}

export interface InviteInspectResult {
  ok: boolean;
  error?: string;
  portalRole?: InvitePortalRole;
  partyLabel?: string;
  invite?: {
    id: string;
    portal_role: string;
    label?: string;
    target_host: string;
    invite_email?: string;
    email_domain?: string;
    require_mfa?: boolean;
    expires_at: string;
    party_label?: string;
    party_scope?: Record<string, unknown>;
  };
  suggestedMfaSecret?: string;
  suggestedOtpauthUri?: string;
}

export async function inspectInviteOnBackend(params: {
  portalRole?: string;
  token: string;
}): Promise<InviteInspectResult> {
  try {
    const res = await fetch(`${getApiBase()}/api/invites/inspect`, {
      method: 'POST',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
      },
      body: JSON.stringify({
        portal_role: params.portalRole || undefined,
        token: params.token,
      }),
      signal: AbortSignal.timeout(8000),
    });
    const data = (await res.json().catch(() => ({}))) as {
      detail?: string;
      portal_role?: string;
      party_label?: string;
      invite?: InviteInspectResult['invite'];
      suggested_mfa_secret?: string;
      suggested_otpauth_uri?: string;
    };
    if (!res.ok) {
      return { ok: false, error: data.detail || 'Portal invite link is invalid or expired.' };
    }
    const resolvedRole = (data.portal_role || data.invite?.portal_role) as InvitePortalRole | undefined;
    return {
      ok: true,
      portalRole: resolvedRole,
      partyLabel: data.party_label || data.invite?.party_label,
      invite: data.invite,
      suggestedMfaSecret: data.suggested_mfa_secret,
      suggestedOtpauthUri: data.suggested_otpauth_uri,
    };
  } catch {
    return { ok: false, error: 'Unable to reach invitation verification service.' };
  }
}

export async function acceptInviteOnBackend(params: {
  portalRole?: string;
  token: string;
  fullName: string;
  email: string;
  password: string;
  enableMfa?: boolean;
  mfaSecret?: string;
  mfaCode?: string;
  expectedSlug?: string;
}): Promise<LoginResult> {
  try {
    const res = await fetch(`${getApiBase()}/api/invites/accept`, {
      method: 'POST',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
      },
      body: JSON.stringify({
        portal_role: params.portalRole || undefined,
        token: params.token,
        full_name: params.fullName,
        email: params.email,
        password: params.password,
        enable_mfa: Boolean(params.enableMfa),
        mfa_secret: params.mfaSecret || undefined,
        mfa_code: params.mfaCode || undefined,
      }),
      signal: AbortSignal.timeout(10000),
    });
    const data = (await res.json().catch(() => ({}))) as {
      detail?: string;
      user?: Record<string, unknown>;
    };
    if (!res.ok) {
      return {
        ok: false,
        error: data.detail || 'Could not accept portal invitation.',
        status: res.status,
      };
    }
    const checked = await fetchCurrentSession(params.expectedSlug);
    if (checked.authenticated && checked.session) {
      return { ok: true, session: checked.session };
    }
    const session = parseUserPayload(data.user);
    if (!session) {
      return { ok: false, error: 'Invitation accepted but session could not be verified.', status: 401 };
    }
    return { ok: true, session };
  } catch {
    return { ok: false, error: 'Unable to reach invitation acceptance server.', status: 0 };
  }
}

export async function changePasswordOnBackend(params: {
  currentPassword: string;
  newPassword: string;
  signOutOtherDevices?: boolean;
}): Promise<{ ok: boolean; error?: string; status: number; sessionVersion?: number }> {
  try {
    const res = await fetch(`${getApiBase()}/api/auth/change-password`, {
      method: 'POST',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
      },
      body: JSON.stringify({
        current_password: params.currentPassword,
        new_password: params.newPassword,
        sign_out_other_devices: params.signOutOtherDevices ?? true,
      }),
      signal: AbortSignal.timeout(12000),
    });
    const data = (await res.json().catch(() => ({}))) as { detail?: string; session_version?: number };
    if (!res.ok) {
      return { ok: false, error: data.detail || 'Could not change password.', status: res.status };
    }
    return { ok: true, status: res.status, sessionVersion: data.session_version };
  } catch {
    return { ok: false, error: 'Unable to reach authentication server.', status: 0 };
  }
}

export async function requestForgotPasswordOnBackend(
  email: string,
): Promise<{ ok: boolean; message?: string; error?: string; status: number }> {
  try {
    const res = await fetch(`${getApiBase()}/api/auth/forgot-password`, {
      method: 'POST',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
      },
      body: JSON.stringify({ email: email.trim().toLowerCase() }),
      signal: AbortSignal.timeout(10000),
    });
    const data = (await res.json().catch(() => ({}))) as { detail?: string; message?: string };
    if (!res.ok) {
      return { ok: false, error: data.detail || 'Could not process password reset request.', status: res.status };
    }
    return { ok: true, message: data.message, status: res.status };
  } catch {
    return { ok: false, error: 'Unable to reach authentication server.', status: 0 };
  }
}

export async function confirmResetPasswordOnBackend(params: {
  token: string;
  newPassword: string;
}): Promise<{ ok: boolean; error?: string; status: number }> {
  try {
    const res = await fetch(`${getApiBase()}/api/auth/reset-password`, {
      method: 'POST',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
      },
      body: JSON.stringify({
        token: params.token.trim(),
        new_password: params.newPassword,
      }),
      signal: AbortSignal.timeout(10000),
    });
    const data = (await res.json().catch(() => ({}))) as { detail?: string };
    if (!res.ok) {
      return { ok: false, error: data.detail || 'Could not reset password.', status: res.status };
    }
    return { ok: true, status: res.status };
  } catch {
    return { ok: false, error: 'Unable to reach authentication server.', status: 0 };
  }
}

export async function setupTotpMfaOnBackend(): Promise<{
  ok: boolean;
  secret?: string;
  otpauthUri?: string;
  mfaEnabled?: boolean;
  error?: string;
}> {
  try {
    const res = await fetch(`${getApiBase()}/api/auth/mfa/setup`, {
      method: 'POST',
      credentials: 'include',
      headers: {
        Accept: 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
      },
      signal: AbortSignal.timeout(8000),
    });
    const data = (await res.json().catch(() => ({}))) as {
      detail?: string;
      secret?: string;
      otpauth_uri?: string;
      mfa_enabled?: boolean;
    };
    if (!res.ok) return { ok: false, error: data.detail || 'Unable to initialize MFA setup.' };
    return { ok: true, secret: data.secret, otpauthUri: data.otpauth_uri, mfaEnabled: data.mfa_enabled };
  } catch {
    return { ok: false, error: 'Unable to reach MFA service.' };
  }
}

export async function verifyTotpMfaOnBackend(params: {
  secret: string;
  code: string;
}): Promise<{ ok: boolean; error?: string }> {
  try {
    const res = await fetch(`${getApiBase()}/api/auth/mfa/verify`, {
      method: 'POST',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
      },
      body: JSON.stringify({ secret: params.secret, code: params.code }),
      signal: AbortSignal.timeout(8000),
    });
    const data = (await res.json().catch(() => ({}))) as { detail?: string };
    if (!res.ok) return { ok: false, error: data.detail || 'Invalid MFA verification code.' };
    return { ok: true };
  } catch {
    return { ok: false, error: 'Unable to reach MFA service.' };
  }
}

export async function disableTotpMfaOnBackend(
  currentPassword: string,
): Promise<{ ok: boolean; error?: string }> {
  try {
    const res = await fetch(`${getApiBase()}/api/auth/mfa/disable`, {
      method: 'POST',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
      },
      body: JSON.stringify({ current_password: currentPassword }),
      signal: AbortSignal.timeout(8000),
    });
    const data = (await res.json().catch(() => ({}))) as { detail?: string };
    if (!res.ok) return { ok: false, error: data.detail || 'Unable to disable MFA.' };
    return { ok: true };
  } catch {
    return { ok: false, error: 'Unable to reach MFA service.' };
  }
}

export interface PartnerSelfRegisterRequest {
  portalRole: Exclude<WtsPortalRole, 'vendor_admin'>;
  fullName: string;
  email: string;
  phone?: string;
  password: string;
  enableMfa?: boolean;
  mfaSecret?: string;
  mfaCode?: string;
  organizationName?: string;
  companyName?: string;
  sourceName?: string;
  facilityName?: string;
  governorate?: string;
  hubFo?: string;
  district?: string;
  location?: string;
  truckCount?: number;
  dailyCapacityM3?: number;
  expectedSlug?: string;
}

export async function fetchRegisterMfaPreviewOnBackend(email: string): Promise<{
  ok: boolean;
  secret?: string;
  otpauthUri?: string;
  error?: string;
}> {
  try {
    const res = await fetch(`${getApiBase()}/api/auth/register/mfa-preview`, {
      method: 'POST',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
      },
      body: JSON.stringify({ email: email.trim().toLowerCase() || undefined }),
      signal: AbortSignal.timeout(8000),
    });
    const data = (await res.json().catch(() => ({}))) as {
      detail?: string;
      secret?: string;
      otpauth_uri?: string;
    };
    if (!res.ok) return { ok: false, error: data.detail || 'Could not generate MFA secret.' };
    return { ok: true, secret: data.secret, otpauthUri: data.otpauth_uri };
  } catch {
    return { ok: false, error: 'Unable to reach MFA service.' };
  }
}

export async function registerPartnerOnBackend(
  params: PartnerSelfRegisterRequest,
): Promise<LoginResult> {
  try {
    const res = await fetch(`${getApiBase()}/api/auth/register`, {
      method: 'POST',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
      },
      body: JSON.stringify({
        portal_role: params.portalRole,
        full_name: params.fullName.trim(),
        email: params.email.trim().toLowerCase(),
        phone: params.phone?.trim() || undefined,
        password: params.password,
        enable_mfa: Boolean(params.enableMfa),
        mfa_secret: params.mfaSecret?.trim() || undefined,
        mfa_code: params.mfaCode?.trim() || undefined,
        organization_name: params.organizationName?.trim() || undefined,
        company_name: params.companyName?.trim() || undefined,
        source_name: params.sourceName?.trim() || undefined,
        facility_name: params.facilityName?.trim() || undefined,
        governorate: params.governorate?.trim() || undefined,
        hub_fo: params.hubFo?.trim() || undefined,
        district: params.district?.trim() || undefined,
        location: params.location?.trim() || undefined,
        truck_count: params.truckCount,
        daily_capacity_m3: params.dailyCapacityM3,
      }),
      signal: AbortSignal.timeout(12000),
    });
    const data = (await res.json().catch(() => ({}))) as {
      detail?: string;
      user?: Record<string, unknown>;
    };
    if (!res.ok) {
      return {
        ok: false,
        error: data.detail || 'Self-registration failed.',
        status: res.status,
      };
    }
    const session = parseUserPayload(data.user);
    if (!session) {
      const checked = await fetchCurrentSession(params.expectedSlug);
      if (checked.authenticated && checked.session) {
        return { ok: true, session: checked.session };
      }
      return { ok: false, error: 'Account created but session could not be verified.', status: 500 };
    }
    if (params.expectedSlug && session.tenantSlug !== params.expectedSlug.trim().toLowerCase()) {
      await logoutSession();
      return {
        ok: false,
        error: 'Cross-tenant session mismatch.',
        status: 403,
      };
    }
    return { ok: true, session };
  } catch {
    return { ok: false, error: 'Unable to reach registration server. Please try again.', status: 0 };
  }
}

export async function fetchOwnAuthProfileOnBackend(): Promise<{
  ok: boolean;
  user?: Record<string, unknown>;
  scope?: Record<string, unknown>;
  error?: string;
}> {
  try {
    const res = await fetch(`${getApiBase()}/api/auth/profile`, {
      method: 'GET',
      credentials: 'include',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(8000),
    });
    const data = (await res.json().catch(() => ({}))) as {
      detail?: string;
      user?: Record<string, unknown>;
      scope?: Record<string, unknown>;
    };
    if (!res.ok) return { ok: false, error: data.detail || 'Could not load profile.' };
    return { ok: true, user: data.user, scope: data.scope };
  } catch {
    return { ok: false, error: 'Unable to reach profile service.' };
  }
}

export async function updateOwnAuthProfileOnBackend(payload: {
  full_name?: string;
  phone?: string;
  org_name?: string;
  party?: Record<string, unknown>;
}): Promise<{
  ok: boolean;
  user?: Record<string, unknown>;
  scope?: Record<string, unknown>;
  error?: string;
}> {
  try {
    const res = await fetch(`${getApiBase()}/api/auth/profile`, {
      method: 'PATCH',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(10000),
    });
    const data = (await res.json().catch(() => ({}))) as {
      detail?: string;
      user?: Record<string, unknown>;
      scope?: Record<string, unknown>;
    };
    if (!res.ok) return { ok: false, error: data.detail || 'Could not update profile.' };
    return { ok: true, user: data.user, scope: data.scope };
  } catch {
    return { ok: false, error: 'Unable to reach profile service.' };
  }
}

export async function revokeOwnOtherSessionsOnBackend(): Promise<{
  ok: boolean;
  sessionVersion?: number;
  error?: string;
}> {
  try {
    const res = await fetch(`${getApiBase()}/api/auth/revoke-other-sessions`, {
      method: 'POST',
      credentials: 'include',
      headers: {
        Accept: 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
      },
      signal: AbortSignal.timeout(8000),
    });
    const data = (await res.json().catch(() => ({}))) as {
      detail?: string;
      session_version?: number;
    };
    if (!res.ok) return { ok: false, error: data.detail || 'Could not revoke sessions.' };
    return { ok: true, sessionVersion: data.session_version };
  } catch {
    return { ok: false, error: 'Unable to reach session service.' };
  }
}

export async function fetchMyAuditLogsOnBackend(): Promise<{
  ok: boolean;
  logs: AccessAuditLog[];
  error?: string;
}> {
  try {
    const res = await fetch(`${getApiBase()}/api/auth/my-audit-logs`, {
      method: 'GET',
      credentials: 'include',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(8000),
    });
    const data = (await res.json().catch(() => ({}))) as {
      detail?: string;
      logs?: Array<Record<string, unknown>>;
    };
    if (!res.ok) return { ok: false, logs: [], error: data.detail || 'Could not load audit activity.' };
    return { ok: true, logs: (data.logs ?? []).map(mapBackendAuditLog) };
  } catch {
    return { ok: false, logs: [], error: 'Unable to reach audit service.' };
  }
}

export async function logoutSession(): Promise<void> {
  try {
    await fetch(`${getApiBase()}/api/auth/logout`, {
      method: 'POST',
      credentials: 'include',
      headers: {
        Accept: 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
      },
      signal: AbortSignal.timeout(4000),
    });
  } catch {
    // Best-effort server logout; client state is always cleared
  }
}
