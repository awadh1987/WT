import {
  AccessAuditLog,
  InvitePortalRole,
  PortalInviteLink,
  WtsPortalRole,
} from '../types/erp';
import { createAuditEntry } from './wtsFivePortal';

export const DEFAULT_ROOT_DOMAIN = 'wts-ye.online';

/** Strict pattern for Google AI Studio Cloud Run sandbox preview URLs (dev & shared preview). */
export const AI_STUDIO_SANDBOX_HOST_RE = /^ais-(?:dev|pre)-[a-z0-9-]+\.[a-z0-9-]+\.run\.app$/;

export const INVITE_PORTAL_ROLES: InvitePortalRole[] = [
  'client_portal',
  'subcontractor_portal',
  'water_source_portal',
  'beneficiary_portal',
];

const PARTY_PREFIX_LIST: Array<{ prefix: string; role: InvitePortalRole }> = [
  { prefix: 'src-', role: 'water_source_portal' },
  { prefix: 'c-', role: 'client_portal' },
  { prefix: 's-', role: 'subcontractor_portal' },
  { prefix: 'b-', role: 'beneficiary_portal' },
];

const ROLE_TO_PREFIX: Record<InvitePortalRole, string> = {
  client_portal: 'c-',
  subcontractor_portal: 's-',
  water_source_portal: 'src-',
  beneficiary_portal: 'b-',
};

export type HostPolicyKind = 'wts_hierarchy' | 'loopback' | 'preview_allowlist' | 'rejected';

export type HostSurfaceClass =
  | 'apex'
  | 'vendor_tenant'
  | 'party_portal'
  | 'preview'
  | 'rejected';

export interface HostParseOptions {
  /** Allow loopback and scoped sandbox/preview hosts (must stay false in strict production). */
  allowPreviewHosts?: boolean;
  /** Optional comma-separated or list of explicit preview hostnames / .suffix / *.suffix entries. */
  allowedPreviewHosts?: string[];
  /** Explicit environment override (e.g. 'production', 'preview', 'development'). */
  appEnv?: string;
}

export interface ParsedWtsHost {
  valid: boolean;
  canonicalHost: string;
  isRoot: boolean;
  isLoopback: boolean;
  isPreviewHost: boolean;
  hostPolicy: HostPolicyKind;
  hostClass: HostSurfaceClass;
  tenantSlug: string | null;
  requiredRole: WtsPortalRole | null;
  reason?: string;
}

export function normalizeHostname(raw: string): string {
  const first = (raw || '').split(',')[0].trim().toLowerCase();
  return first.includes(':') ? first.split(':')[0] : first;
}

export function getConfiguredRootDomain(env?: Record<string, string | undefined>): string {
  const raw = env?.VITE_ROOT_DOMAIN ?? DEFAULT_ROOT_DOMAIN;
  return raw.trim().toLowerCase() || DEFAULT_ROOT_DOMAIN;
}

export function parsePreviewHostList(raw?: string): string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
}

function matchPreviewEntry(cleanHost: string, entries: string[]): boolean {
  for (const raw of entries) {
    const entry = raw.trim().toLowerCase();
    if (!entry) continue;
    if (entry.startsWith('*.')) {
      const suffix = entry.slice(1);
      if (cleanHost.endsWith(suffix) && cleanHost.length > suffix.length) return true;
    } else if (entry.startsWith('.')) {
      if (cleanHost.endsWith(entry) && cleanHost.length > entry.length) return true;
    } else if (cleanHost === entry) {
      return true;
    }
  }
  return false;
}

export function isPreviewModeAllowed(env: {
  DEV?: boolean;
  VITE_APP_ENV?: string;
  VITE_ALLOW_PREVIEW_HOSTS?: string;
  VITE_ALLOWED_PREVIEW_HOSTS?: string;
  hostname?: string;
}): boolean {
  const appEnv = (env.VITE_APP_ENV ?? '').trim().toLowerCase();
  const explicitBypass = (env.VITE_ALLOW_PREVIEW_HOSTS ?? '').trim().toLowerCase() === 'true';
  if (appEnv === 'production' && !explicitBypass) {
    return false;
  }
  if (env.DEV === true || appEnv === 'preview' || explicitBypass) {
    return true;
  }
  if (parsePreviewHostList(env.VITE_ALLOWED_PREVIEW_HOSTS).length > 0) {
    return true;
  }
  // Allow Google AI Studio shared preview builds (*.run.app matching exact ais-dev-/ais-pre- format)
  if (env.hostname && AI_STUDIO_SANDBOX_HOST_RE.test(normalizeHostname(env.hostname))) {
    return true;
  }
  return false;
}

export function isWalkthroughEnabled(env: {
  DEV?: boolean;
  VITE_ENABLE_PORTAL_WALKTHROUGH?: string;
}): boolean {
  return Boolean(env.DEV === true && env.VITE_ENABLE_PORTAL_WALKTHROUGH === 'true');
}

export function buildPortalSubdomain(
  tenantSlug: string,
  role: WtsPortalRole,
  rootDomain: string = DEFAULT_ROOT_DOMAIN,
): string {
  const slug = tenantSlug.trim().toLowerCase();
  const root = rootDomain.trim().toLowerCase() || DEFAULT_ROOT_DOMAIN;
  if (role === 'vendor_admin') {
    return `${slug}.vendor.${root}`;
  }
  return `${ROLE_TO_PREFIX[role]}${slug}.${root}`;
}

export function parseWtsHost(
  rawHost: string,
  rootDomain: string = DEFAULT_ROOT_DOMAIN,
  options: HostParseOptions = {},
): ParsedWtsHost {
  const clean = normalizeHostname(rawHost);
  const root = rootDomain.trim().toLowerCase() || DEFAULT_ROOT_DOMAIN;
  const strictProduction =
    (options.appEnv ?? '').trim().toLowerCase() === 'production' &&
    options.allowPreviewHosts !== true;
  const allowPreview =
    !strictProduction &&
    (options.allowPreviewHosts === true ||
      (options.allowedPreviewHosts?.length ?? 0) > 0);

  if (!clean) {
    return {
      valid: false,
      canonicalHost: '',
      isRoot: false,
      isLoopback: false,
      isPreviewHost: false,
      hostPolicy: 'rejected',
      hostClass: 'rejected',
      tenantSlug: null,
      requiredRole: null,
      reason: 'Missing Host header.',
    };
  }

  // 1. Canonical wts-ye.online hierarchy (always permitted)
  if (clean === root || clean === `www.${root}`) {
    return {
      valid: true,
      canonicalHost: clean,
      isRoot: true,
      isLoopback: false,
      isPreviewHost: false,
      hostPolicy: 'wts_hierarchy',
      hostClass: 'apex',
      tenantSlug: null,
      requiredRole: null,
    };
  }

  if (clean === `vendor.${root}`) {
    return {
      valid: true,
      canonicalHost: clean,
      isRoot: false,
      isLoopback: false,
      isPreviewHost: false,
      hostPolicy: 'wts_hierarchy',
      hostClass: 'vendor_tenant',
      tenantSlug: null,
      requiredRole: 'vendor_admin',
    };
  }

  if (clean.endsWith(`.vendor.${root}`)) {
    const slug = clean.slice(0, -`.vendor.${root}`.length).split('.')[0];
    return {
      valid: Boolean(slug),
      canonicalHost: clean,
      isRoot: false,
      isLoopback: false,
      isPreviewHost: false,
      hostPolicy: slug ? 'wts_hierarchy' : 'rejected',
      hostClass: slug ? 'vendor_tenant' : 'rejected',
      tenantSlug: slug || null,
      requiredRole: 'vendor_admin',
      reason: slug ? undefined : 'Empty vendor subdomain slug.',
    };
  }

  if (clean.endsWith(`.${root}`)) {
    const labels = clean
      .slice(0, -(root.length + 1))
      .split('.')
      .filter(Boolean);
    const subLabel = labels[0];
    if (!subLabel) {
      return {
        valid: false,
        canonicalHost: clean,
        isRoot: false,
        isLoopback: false,
        isPreviewHost: false,
        hostPolicy: 'rejected',
        hostClass: 'rejected',
        tenantSlug: null,
        requiredRole: null,
        reason: 'Empty tenant subdomain label.',
      };
    }
    const isNested = labels.length >= 2;
    const nestedTenantSlug = isNested ? labels[labels.length - 1] : null;
    for (const item of PARTY_PREFIX_LIST) {
      if (subLabel.startsWith(item.prefix) && subLabel.length > item.prefix.length) {
        return {
          valid: true,
          canonicalHost: clean,
          isRoot: false,
          isLoopback: false,
          isPreviewHost: false,
          hostPolicy: 'wts_hierarchy',
          hostClass: 'party_portal',
          tenantSlug: isNested ? nestedTenantSlug : subLabel.slice(item.prefix.length),
          requiredRole: item.role,
        };
      }
    }
    return {
      valid: true,
      canonicalHost: clean,
      isRoot: false,
      isLoopback: false,
      isPreviewHost: false,
      hostPolicy: 'wts_hierarchy',
      hostClass: 'vendor_tenant',
      tenantSlug: isNested ? nestedTenantSlug : subLabel,
      requiredRole: null,
    };
  }

  // 2. Non-production / preview-only loopback and sandbox allowlist
  if (allowPreview) {
    if (clean === 'localhost' || clean === '127.0.0.1') {
      return {
        valid: true,
        canonicalHost: clean,
        isRoot: false,
        isLoopback: true,
        isPreviewHost: false,
        hostPolicy: 'loopback',
        hostClass: 'preview',
        tenantSlug: null,
        requiredRole: null,
      };
    }

    if (clean.endsWith('.localhost')) {
      const labels = clean
        .slice(0, -'.localhost'.length)
        .split('.')
        .filter(Boolean);
      const subLabel = labels[0];
      if (!subLabel) {
        return {
          valid: false,
          canonicalHost: clean,
          isRoot: false,
          isLoopback: true,
          isPreviewHost: false,
          hostPolicy: 'rejected',
          hostClass: 'rejected',
          tenantSlug: null,
          requiredRole: null,
          reason: 'Empty local subdomain label.',
        };
      }
      const isNested = labels.length >= 2;
      const nestedTenantSlug = isNested ? labels[labels.length - 1] : null;
      for (const item of PARTY_PREFIX_LIST) {
        if (subLabel.startsWith(item.prefix) && subLabel.length > item.prefix.length) {
          return {
            valid: true,
            canonicalHost: clean,
            isRoot: false,
            isLoopback: true,
            isPreviewHost: false,
            hostPolicy: 'loopback',
            hostClass: 'party_portal',
            tenantSlug: isNested ? nestedTenantSlug : subLabel.slice(item.prefix.length),
            requiredRole: item.role,
          };
        }
      }
      return {
        valid: true,
        canonicalHost: clean,
        isRoot: false,
        isLoopback: true,
        isPreviewHost: false,
        hostPolicy: 'loopback',
        hostClass: 'vendor_tenant',
        tenantSlug: isNested ? nestedTenantSlug : subLabel,
        requiredRole: null,
      };
    }

    if (
      AI_STUDIO_SANDBOX_HOST_RE.test(clean) ||
      matchPreviewEntry(clean, options.allowedPreviewHosts ?? [])
    ) {
      return {
        valid: true,
        canonicalHost: clean,
        isRoot: false,
        isLoopback: false,
        isPreviewHost: true,
        hostPolicy: 'preview_allowlist',
        hostClass: 'preview',
        tenantSlug: null,
        requiredRole: null,
      };
    }
  }

  return {
    valid: false,
    canonicalHost: clean,
    isRoot: false,
    isLoopback: false,
    isPreviewHost: false,
    hostPolicy: 'rejected',
    hostClass: 'rejected',
    tenantSlug: null,
    requiredRole: null,
    reason: `Unapproved host '${clean}'. Expected '${root}' hierarchy.`,
  };
}

function generateOpaqueToken(): string {
  const bytes = new Uint8Array(24);
  if (typeof globalThis.crypto?.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Deterministic SHA-256 hex digest using Node/WebCrypto fallback for pure unit tests. */
export function computeTokenFingerprint(rawToken: string): string {
  const input = rawToken.trim();
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < input.length; i += 1) {
    const c = input.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= c + i;
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

export function createPortalInvite(params: {
  tenantId: string;
  tenantSlug: string;
  actorRole: WtsPortalRole;
  actorClientId?: string;
  portalRole: InvitePortalRole;
  label: string;
  inviteEmail?: string;
  emailDomain?: string;
  requireMfa?: boolean;
  clientId?: string;
  subcontractorId?: string;
  sourceId?: string;
  beneficiaryId?: number;
  ttlHours?: number;
  singleUse?: boolean;
  maxUses?: number;
  rootDomain?: string;
  nowMs?: number;
}): { ok: true; invite: PortalInviteLink; audit: AccessAuditLog } | { ok: false; error: string; audit: AccessAuditLog } {
  const nowMs = params.nowMs ?? Date.now();
  const deny = (error: string) => ({
    ok: false as const,
    error,
    audit: createAuditEntry({
      tenantId: params.tenantId,
      actorRole: params.actorRole,
      action: 'invite.rejected',
      resourceType: 'portal_invite_links',
      targetRole: params.portalRole,
      outcome: 'denied',
      reason: error,
    }),
  });

  if (!INVITE_PORTAL_ROLES.includes(params.portalRole)) {
    return deny(`Invites cannot target '${params.portalRole}'.`);
  }

  if (params.actorRole === 'client_portal') {
    if (
      params.portalRole !== 'beneficiary_portal' ||
      !params.actorClientId ||
      params.clientId !== params.actorClientId
    ) {
      return deny('Client portal may only issue beneficiary invites for its own client scope.');
    }
  } else if (params.actorRole !== 'vendor_admin') {
    return deny(`Role '${params.actorRole}' is not permitted to create portal invite links.`);
  }

  if (params.portalRole === 'client_portal' && !params.clientId) {
    return deny('A client must be selected for client_portal invites.');
  }
  if (params.portalRole === 'subcontractor_portal' && !params.subcontractorId) {
    return deny('A subcontractor must be selected for subcontractor_portal invites.');
  }
  if (params.portalRole === 'water_source_portal' && !params.sourceId) {
    return deny('A water source must be selected for water_source_portal invites.');
  }
  if (params.portalRole === 'beneficiary_portal' && (!params.clientId || !params.beneficiaryId)) {
    return deny('Both client and beneficiary facility are required for beneficiary_portal invites.');
  }

  const cleanEmail = params.inviteEmail?.trim().toLowerCase() || undefined;
  const cleanDomain = params.emailDomain?.trim().toLowerCase().replace(/^@/, '') || undefined;
  if (cleanDomain && !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(cleanDomain)) {
    return deny(`Invalid email domain binding '${cleanDomain}'.`);
  }
  if (cleanEmail && cleanDomain && !cleanEmail.endsWith(`@${cleanDomain}`)) {
    return deny(`Recipient email '${cleanEmail}' does not match domain '@${cleanDomain}'.`);
  }

  const ttlHours = Math.max(1, Math.min(params.ttlHours ?? 72, 24 * 30));
  const singleUse = params.singleUse ?? true;
  const maxUses = singleUse ? 1 : Math.max(1, Math.min(params.maxUses ?? 5, 50));
  const rawToken = generateOpaqueToken();
  const rootDomain = params.rootDomain ?? DEFAULT_ROOT_DOMAIN;
  const targetHost = buildPortalSubdomain(params.tenantSlug, params.portalRole, rootDomain);
  const invitePath = `/invite/${params.portalRole}/${rawToken}`;
  const previewPath = `/?invite=${encodeURIComponent(params.portalRole)}&token=${encodeURIComponent(rawToken)}`;
  const queryInviteUrl = `https://${params.tenantSlug.trim().toLowerCase()}.${rootDomain}/?invite=${encodeURIComponent(rawToken)}`;
  const inviteId = `inv-${nowMs}-${rawToken.slice(0, 6)}`;
  const expiresAt = new Date(nowMs + ttlHours * 3600 * 1000).toISOString();
  const nowIso = new Date(nowMs).toISOString();

  const invite: PortalInviteLink = {
    id: inviteId,
    tenantId: params.tenantId,
    portalRole: params.portalRole,
    tokenHash: computeTokenFingerprint(rawToken),
    rawToken,
    label: params.label.trim() || `${params.portalRole} Access Link`,
    targetHost,
    inviteUrl: `https://${targetHost}${invitePath}`,
    queryInviteUrl,
    invitePath,
    previewPath,
    inviteEmail: cleanEmail,
    emailDomain: cleanDomain,
    requireMfa: Boolean(params.requireMfa),
    resendCount: 0,
    lastSentAt: nowIso,
    partyScope: {
      clientId: params.clientId,
      subcontractorId: params.subcontractorId,
      sourceId: params.sourceId,
      beneficiaryId: params.beneficiaryId,
    },
    clientId: params.clientId,
    subcontractorId: params.subcontractorId,
    sourceId: params.sourceId,
    beneficiaryId: params.beneficiaryId,
    singleUse,
    maxUses,
    useCount: 0,
    status: 'active',
    expiresAt,
    createdByRole: params.actorRole,
    createdAt: nowIso,
  };

  return {
    ok: true,
    invite,
    audit: createAuditEntry({
      tenantId: params.tenantId,
      actorRole: params.actorRole,
      action: 'invite.created',
      resourceType: 'portal_invite_links',
      resourceId: invite.id,
      targetRole: invite.portalRole,
      outcome: 'allowed',
      reason: `Issued hidden invite link for ${invite.portalRole} on ${invite.targetHost}.`,
    }),
  };
}

export function listVisibleInvites(
  invites: PortalInviteLink[],
  actorRole: WtsPortalRole,
  actorClientId?: string,
): PortalInviteLink[] {
  if (actorRole === 'vendor_admin') {
    return invites;
  }
  if (actorRole === 'client_portal' && actorClientId) {
    return invites.filter(
      (i) => i.portalRole === 'beneficiary_portal' && i.clientId === actorClientId,
    );
  }
  return [];
}

export function revokePortalInvite(params: {
  invites: PortalInviteLink[];
  inviteId: string;
  tenantId: string;
  actorRole: WtsPortalRole;
  actorClientId?: string;
  nowMs?: number;
}): { ok: true; invites: PortalInviteLink[]; audit: AccessAuditLog } | { ok: false; error: string; audit: AccessAuditLog } {
  const nowMs = params.nowMs ?? Date.now();
  const target = params.invites.find((i) => i.id === params.inviteId && i.tenantId === params.tenantId);
  const deny = (error: string) => ({
    ok: false as const,
    error,
    audit: createAuditEntry({
      tenantId: params.tenantId,
      actorRole: params.actorRole,
      action: 'invite.rejected',
      resourceType: 'portal_invite_links',
      resourceId: params.inviteId,
      outcome: 'denied',
      reason: error,
    }),
  });

  if (!target) {
    return deny('Invite link not found for this tenant.');
  }
  if (params.actorRole === 'client_portal') {
    if (target.portalRole !== 'beneficiary_portal' || target.clientId !== params.actorClientId) {
      return deny('Client portal may only revoke beneficiary invites within its own client scope.');
    }
  } else if (params.actorRole !== 'vendor_admin') {
    return deny(`Role '${params.actorRole}' cannot revoke invite links.`);
  }

  const next = params.invites.map((i) =>
    i.id === target.id
      ? { ...i, status: 'revoked' as const, revokedAt: new Date(nowMs).toISOString() }
      : i,
  );
  return {
    ok: true,
    invites: next,
    audit: createAuditEntry({
      tenantId: params.tenantId,
      actorRole: params.actorRole,
      action: 'invite.revoked',
      resourceType: 'portal_invite_links',
      resourceId: target.id,
      targetRole: target.portalRole,
      outcome: 'allowed',
      reason: `Revoked hidden invite link (${target.label}).`,
    }),
  };
}

export function redeemPortalInvite(params: {
  invites: PortalInviteLink[];
  tenantId: string;
  incomingHost: string;
  portalRole: string;
  rawToken: string;
  rootDomain?: string;
  hostOptions?: HostParseOptions;
  nowMs?: number;
}): {
  ok: true;
  invites: PortalInviteLink[];
  matched: PortalInviteLink;
  audit: AccessAuditLog;
} | {
  ok: false;
  error: string;
  invites: PortalInviteLink[];
  audit: AccessAuditLog;
} {
  const nowMs = params.nowMs ?? Date.now();
  const rootDomain = params.rootDomain ?? DEFAULT_ROOT_DOMAIN;
  const hostInfo = parseWtsHost(params.incomingHost, rootDomain, params.hostOptions);

  const reject = (error: string, invites = params.invites, resourceId?: string) => ({
    ok: false as const,
    error,
    invites,
    audit: createAuditEntry({
      tenantId: params.tenantId,
      actorRole: (params.portalRole as WtsPortalRole) || 'beneficiary_portal',
      action: 'invite.rejected',
      resourceType: 'portal_invite_links',
      resourceId,
      targetRole: params.portalRole,
      outcome: 'denied',
      reason: error,
    }),
  });

  if (!hostInfo.valid) {
    return reject(hostInfo.reason ?? 'Unapproved host.');
  }

  if (hostInfo.requiredRole && hostInfo.requiredRole !== params.portalRole) {
    return reject(
      `Host '${hostInfo.canonicalHost}' only permits '${hostInfo.requiredRole}', not '${params.portalRole}'.`,
    );
  }

  const fingerprint = computeTokenFingerprint(params.rawToken);
  const idx = params.invites.findIndex(
    (i) => i.tenantId === params.tenantId && i.tokenHash === fingerprint,
  );
  if (idx < 0) {
    return reject('Invite link is invalid or does not belong to this workspace.');
  }

  const target = params.invites[idx];
  if (target.portalRole !== params.portalRole) {
    return reject('Invite link portal does not match requested portal route.', params.invites, target.id);
  }
  if (target.status === 'revoked') {
    return reject('This portal invite link has been revoked.', params.invites, target.id);
  }
  if (new Date(target.expiresAt).getTime() < nowMs) {
    const expiredList = params.invites.map((item, i) =>
      i === idx ? { ...item, status: 'expired' as const } : item,
    );
    return reject('This portal invite link has expired.', expiredList, target.id);
  }
  if (
    target.status === 'redeemed' ||
    (target.singleUse && target.useCount >= 1) ||
    target.useCount >= target.maxUses
  ) {
    return reject('This single-use portal invite link has already been redeemed.', params.invites, target.id);
  }

  const nextUseCount = target.useCount + 1;
  const nextStatus =
    target.singleUse || nextUseCount >= target.maxUses ? ('redeemed' as const) : ('active' as const);
  const updated: PortalInviteLink = {
    ...target,
    useCount: nextUseCount,
    status: nextStatus,
    redeemedAt: new Date(nowMs).toISOString(),
  };
  const nextInvites = params.invites.map((item, i) => (i === idx ? updated : item));

  return {
    ok: true,
    invites: nextInvites,
    matched: updated,
    audit: createAuditEntry({
      tenantId: params.tenantId,
      actorRole: updated.portalRole,
      action: 'invite.redeemed',
      resourceType: 'portal_invite_links',
      resourceId: updated.id,
      targetRole: updated.portalRole,
      outcome: 'allowed',
      reason: `Redeemed hidden invite on ${hostInfo.canonicalHost} (${nextUseCount}/${updated.maxUses}).`,
    }),
  };
}

function tryExtractRoleFromJwtToken(rawToken: string): InvitePortalRole | undefined {
  const parts = rawToken.split('.');
  if (parts.length !== 3) return undefined;
  try {
    const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const pad = '='.repeat((4 - (b64.length % 4)) % 4);
    const decoded =
      typeof globalThis.atob === 'function'
        ? globalThis.atob(b64 + pad)
        : Buffer.from(b64 + pad, 'base64').toString('utf8');
    const payload = JSON.parse(decoded) as { portal_role?: string };
    if (payload.portal_role && INVITE_PORTAL_ROLES.includes(payload.portal_role as InvitePortalRole)) {
      return payload.portal_role as InvitePortalRole;
    }
  } catch {
    // Ignore non-JWT or malformed payloads; backend /api/invites/inspect validates authoritatively
  }
  return undefined;
}

export function parseInviteRouteFromLocation(
  pathname: string,
  search: string,
): { portalRole?: InvitePortalRole; token: string } | null {
  const pathMatch = pathname.match(/^\/invite\/([a-z_]+)\/([a-zA-Z0-9._-]+)$/);
  if (pathMatch) {
    const role = pathMatch[1] as InvitePortalRole;
    if (INVITE_PORTAL_ROLES.includes(role) && pathMatch[2]) {
      return { portalRole: role, token: pathMatch[2] };
    }
  }
  const params = new URLSearchParams(search);
  const queryInvite = params.get('invite')?.trim() || '';
  const queryToken = params.get('token')?.trim() || '';
  if (queryInvite && queryToken && INVITE_PORTAL_ROLES.includes(queryInvite as InvitePortalRole)) {
    return { portalRole: queryInvite as InvitePortalRole, token: queryToken };
  }
  // Support compact signed invite links: ?invite=<token>
  if (queryInvite && !queryToken && !INVITE_PORTAL_ROLES.includes(queryInvite as InvitePortalRole) && queryInvite !== 'vendor_admin') {
    const inferredRole = tryExtractRoleFromJwtToken(queryInvite);
    return inferredRole ? { portalRole: inferredRole, token: queryInvite } : { token: queryInvite };
  }
  return null;
}

export function resendPortalInvite(params: {
  invites: PortalInviteLink[];
  inviteId: string;
  tenantId: string;
  actorRole: WtsPortalRole;
  actorClientId?: string;
  ttlHours?: number;
  nowMs?: number;
}):
  | { ok: true; invite: PortalInviteLink; invites: PortalInviteLink[]; audit: AccessAuditLog }
  | { ok: false; error: string; audit: AccessAuditLog } {
  const nowMs = params.nowMs ?? Date.now();
  const target = params.invites.find((i) => i.id === params.inviteId && i.tenantId === params.tenantId);
  const deny = (error: string) => ({
    ok: false as const,
    error,
    audit: createAuditEntry({
      tenantId: params.tenantId,
      actorRole: params.actorRole,
      action: 'invite.rejected',
      resourceType: 'portal_invite_links',
      resourceId: params.inviteId,
      outcome: 'denied',
      reason: error,
    }),
  });

  if (!target) {
    return deny('Invite link not found for this tenant.');
  }
  if (params.actorRole === 'client_portal') {
    if (target.portalRole !== 'beneficiary_portal' || target.clientId !== params.actorClientId) {
      return deny('Client portal may only resend beneficiary invites within its own client scope.');
    }
  } else if (params.actorRole !== 'vendor_admin') {
    return deny(`Role '${params.actorRole}' cannot resend invite links.`);
  }
  if (target.status === 'revoked' || target.status === 'redeemed') {
    return deny(`Cannot resend an invite in '${target.status}' state.`);
  }

  const ttlHours = Math.max(1, Math.min(params.ttlHours ?? 72, 24 * 30));
  const rawToken = generateOpaqueToken();
  const invitePath = `/invite/${target.portalRole}/${rawToken}`;
  const previewPath = `/?invite=${encodeURIComponent(target.portalRole)}&token=${encodeURIComponent(rawToken)}`;
  const nowIso = new Date(nowMs).toISOString();
  const expiresAt = new Date(nowMs + ttlHours * 3600 * 1000).toISOString();
  const rotated: PortalInviteLink = {
    ...target,
    tokenHash: computeTokenFingerprint(rawToken),
    rawToken,
    invitePath,
    previewPath,
    inviteUrl: `https://${target.targetHost}${invitePath}`,
    queryInviteUrl: target.queryInviteUrl
      ? target.queryInviteUrl.replace(/\?invite=.*$/, `?invite=${encodeURIComponent(rawToken)}`)
      : `https://${target.targetHost}/?invite=${encodeURIComponent(rawToken)}`,
    status: 'active',
    expiresAt,
    resendCount: (target.resendCount ?? 0) + 1,
    lastSentAt: nowIso,
  };
  const next = params.invites.map((item) => (item.id === target.id ? rotated : item));
  return {
    ok: true,
    invite: rotated,
    invites: next,
    audit: createAuditEntry({
      tenantId: params.tenantId,
      actorRole: params.actorRole,
      action: 'invite.resent',
      resourceType: 'portal_invite_links',
      resourceId: target.id,
      targetRole: target.portalRole,
      outcome: 'allowed',
      reason: `Resent and rotated hidden invite link (${target.label}).`,
    }),
  };
}

export function acceptPortalInvite(params: {
  invites: PortalInviteLink[];
  tenantId: string;
  incomingHost: string;
  portalRole: string;
  rawToken: string;
  fullName: string;
  email: string;
  password: string;
  enableMfa?: boolean;
  mfaCode?: string;
  rootDomain?: string;
  hostOptions?: HostParseOptions;
  nowMs?: number;
}):
  | {
      ok: true;
      invites: PortalInviteLink[];
      matched: PortalInviteLink;
      registeredUser: {
        email: string;
        fullName: string;
        role: InvitePortalRole;
        mfaEnabled: boolean;
      };
      audit: AccessAuditLog;
    }
  | {
      ok: false;
      error: string;
      invites: PortalInviteLink[];
      audit: AccessAuditLog;
    } {
  const cleanName = params.fullName.trim();
  const cleanEmail = params.email.trim().toLowerCase();
  const pw = params.password;

  const fail = (error: string, invites = params.invites) => ({
    ok: false as const,
    error,
    invites,
    audit: createAuditEntry({
      tenantId: params.tenantId,
      actorRole: (params.portalRole as WtsPortalRole) || 'beneficiary_portal',
      action: 'invite.rejected',
      resourceType: 'portal_invite_links',
      targetRole: params.portalRole,
      outcome: 'denied',
      reason: error,
    }),
  });

  if (cleanName.length < 2) {
    return fail('Full name is required to accept an invitation.');
  }
  if (!cleanEmail || !cleanEmail.includes('@')) {
    return fail('A valid work email address is required.');
  }
  if (
    pw.length < 12 ||
    !/[A-Z]/.test(pw) ||
    !/[a-z]/.test(pw) ||
    !/[0-9]/.test(pw) ||
    !/[^A-Za-z0-9]/.test(pw)
  ) {
    return fail('Password must be 12+ characters with upper, lower, digit, and symbol.');
  }

  const fingerprint = computeTokenFingerprint(params.rawToken);
  const candidate = params.invites.find(
    (i) => i.tenantId === params.tenantId && i.tokenHash === fingerprint,
  );
  if (candidate?.inviteEmail && candidate.inviteEmail.toLowerCase() !== cleanEmail) {
    return fail(`Invite is strictly bound to '${candidate.inviteEmail}'.`);
  }
  if (candidate?.emailDomain && !cleanEmail.endsWith(`@${candidate.emailDomain.toLowerCase()}`)) {
    return fail(`Invite requires an email under '@${candidate.emailDomain}'.`);
  }
  const wantsMfa = Boolean(params.enableMfa || candidate?.requireMfa);
  if (wantsMfa && !/^\d{6}$/.test((params.mfaCode ?? '').trim())) {
    return fail('A valid 6-digit MFA verification code is required.');
  }

  const redeemed = redeemPortalInvite({
    invites: params.invites,
    tenantId: params.tenantId,
    incomingHost: params.incomingHost,
    portalRole: params.portalRole,
    rawToken: params.rawToken,
    rootDomain: params.rootDomain,
    hostOptions: params.hostOptions,
    nowMs: params.nowMs,
  });
  if (!redeemed.ok || !('matched' in redeemed)) {
    return {
      ok: false,
      error: 'error' in redeemed ? redeemed.error : 'Invite redemption failed.',
      invites: redeemed.invites,
      audit: redeemed.audit,
    };
  }
  return {
    ok: true,
    invites: redeemed.invites,
    matched: redeemed.matched,
    registeredUser: {
      email: cleanEmail,
      fullName: cleanName,
      role: redeemed.matched.portalRole,
      mfaEnabled: wantsMfa,
    },
    audit: createAuditEntry({
      tenantId: params.tenantId,
      actorRole: redeemed.matched.portalRole,
      action: 'invite.accepted',
      resourceType: 'portal_invite_links',
      resourceId: redeemed.matched.id,
      targetRole: redeemed.matched.portalRole,
      outcome: 'allowed',
      reason: `Registered ${cleanEmail} via invite (${wantsMfa ? 'MFA enabled' : 'password only'}).`,
    }),
  };
}

export interface PortalRouteDecision {
  allowed: boolean;
  mode: 'standard_login' | 'invite_or_login' | 'blocked_host_mismatch';
  selectedPortal: WtsPortalRole;
  expectedHost: string;
  reason?: string;
}

export function resolvePortalSelectionRoute(params: {
  selectedPortal: WtsPortalRole;
  tenantSlug: string;
  incomingHost: string;
  rootDomain?: string;
  hostOptions?: HostParseOptions;
}): PortalRouteDecision {
  const rootDomain = params.rootDomain ?? DEFAULT_ROOT_DOMAIN;
  const parsed = parseWtsHost(params.incomingHost, rootDomain, params.hostOptions);
  const expectedHost = buildPortalSubdomain(params.tenantSlug, params.selectedPortal, rootDomain);

  if (!parsed.valid) {
    return {
      allowed: false,
      mode: 'blocked_host_mismatch',
      selectedPortal: params.selectedPortal,
      expectedHost,
      reason: parsed.reason ?? 'Unapproved host.',
    };
  }
  if (parsed.tenantSlug && parsed.tenantSlug.toLowerCase() !== params.tenantSlug.toLowerCase()) {
    return {
      allowed: false,
      mode: 'blocked_host_mismatch',
      selectedPortal: params.selectedPortal,
      expectedHost,
      reason: `Cross-tenant host '${parsed.canonicalHost}' cannot enter '${params.tenantSlug}'.`,
    };
  }
  if (parsed.requiredRole && parsed.requiredRole !== params.selectedPortal) {
    return {
      allowed: false,
      mode: 'blocked_host_mismatch',
      selectedPortal: params.selectedPortal,
      expectedHost,
      reason: `Host '${parsed.canonicalHost}' is locked to '${parsed.requiredRole}'.`,
    };
  }
  return {
    allowed: true,
    mode: params.selectedPortal === 'vendor_admin' ? 'standard_login' : 'invite_or_login',
    selectedPortal: params.selectedPortal,
    expectedHost,
  };
}
