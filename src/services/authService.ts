import { WtsPortalRole } from '../types/erp';
import { normalizeWtsRole } from '../utils/wtsFivePortal';
import { isPreviewModeAllowed } from '../utils/portalInvites';

export interface AuthenticatedSession {
  userId: string;
  email: string;
  fullName: string;
  role: WtsPortalRole;
  rawRole: string;
  tenantId?: string;
  tenantSlug: string;
  host?: string;
  orgName?: string;
  vendorId?: string;
  clientId?: string;
  subcontractorId?: string;
  sourceId?: string;
  beneficiaryId?: number;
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
    role: normalizedRole,
    rawRole: String(rawUser.role ?? normalizedRole),
    tenantId: rawUser.tenant_id ? String(rawUser.tenant_id) : undefined,
    tenantSlug,
    host: rawUser.host ? String(rawUser.host).toLowerCase() : undefined,
    orgName: rawUser.org_name ? String(rawUser.org_name) : undefined,
    vendorId: rawUser.vendor_id ? String(rawUser.vendor_id) : undefined,
    clientId: rawUser.client_id ? String(rawUser.client_id) : undefined,
    subcontractorId: rawUser.subcontractor_id ? String(rawUser.subcontractor_id) : undefined,
    sourceId: rawUser.source_id ? String(rawUser.source_id) : undefined,
    beneficiaryId: Number.isFinite(parsedBeneficiary) ? parsedBeneficiary : undefined,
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
  invite?: {
    id: string;
    portal_role: string;
    label?: string;
    target_host: string;
    invite_email?: string;
    email_domain?: string;
    require_mfa?: boolean;
    expires_at: string;
    party_scope?: Record<string, unknown>;
  };
  suggestedMfaSecret?: string;
  suggestedOtpauthUri?: string;
}

export async function inspectInviteOnBackend(params: {
  portalRole: string;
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
        portal_role: params.portalRole,
        token: params.token,
      }),
      signal: AbortSignal.timeout(8000),
    });
    const data = (await res.json().catch(() => ({}))) as {
      detail?: string;
      invite?: InviteInspectResult['invite'];
      suggested_mfa_secret?: string;
      suggested_otpauth_uri?: string;
    };
    if (!res.ok) {
      return { ok: false, error: data.detail || 'Portal invite link is invalid or expired.' };
    }
    return {
      ok: true,
      invite: data.invite,
      suggestedMfaSecret: data.suggested_mfa_secret,
      suggestedOtpauthUri: data.suggested_otpauth_uri,
    };
  } catch {
    return { ok: false, error: 'Unable to reach invitation verification service.' };
  }
}

export async function acceptInviteOnBackend(params: {
  portalRole: string;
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
        portal_role: params.portalRole,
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
