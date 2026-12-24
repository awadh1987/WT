import { sanitizePlainText } from './mediaAndSlides';
import type { WtsPortalRole } from '../types/erp';

export interface UserProfileRecord {
  userId: string;
  tenantSlug: string;
  role: WtsPortalRole;
  displayName: string;
  email: string;
  locale: 'en' | 'ar';
  timezone: string;
  avatarInitials: string;
  notifications: {
    email: boolean;
    capa: boolean;
    delivery: boolean;
    quietHoursEnabled?: boolean;
  };
  sessionVersion: number;
  updatedAt: string;
}

export interface PasswordStrengthResult {
  score: number; // 0..5
  valid: boolean;
  label: 'weak' | 'fair' | 'strong';
  checks: {
    length: boolean;
    upper: boolean;
    lower: boolean;
    digit: boolean;
    symbol: boolean;
  };
}

export interface ResetTokenSandboxRecord {
  tokenId: string;
  token: string;
  tenantSlug: string;
  host: string;
  email: string;
  expiresAtMs: number;
  usedAtMs?: number;
}

export interface OfflineQueueItem {
  id: string;
  portalRole: WtsPortalRole;
  formCode: string;
  summary: string;
  createdAt: string;
}

export const RESET_TOKEN_TTL_MS = 30 * 60 * 1000;
export const RESET_MAX_REQUESTS = 5;
export const RESET_WINDOW_MS = 15 * 60 * 1000;

export function evaluatePasswordStrength(password: string): PasswordStrengthResult {
  const val = String(password || '');
  const checks = {
    length: val.length >= 10,
    upper: /[A-Z]/.test(val),
    lower: /[a-z]/.test(val),
    digit: /\d/.test(val),
    symbol: /[^A-Za-z0-9]/.test(val),
  };
  const score = Object.values(checks).filter(Boolean).length;
  const valid = score === 5;
  const label: PasswordStrengthResult['label'] = score >= 5 ? 'strong' : score >= 3 ? 'fair' : 'weak';
  return { score, valid, label, checks };
}

export function sanitizeProfilePatch(
  current: UserProfileRecord,
  patch: Partial<Pick<UserProfileRecord, 'displayName' | 'locale' | 'timezone' | 'avatarInitials' | 'notifications'>>,
): UserProfileRecord {
  const displayName = sanitizePlainText(patch.displayName ?? current.displayName, 120) || current.displayName;
  const initialsRaw = sanitizePlainText(patch.avatarInitials ?? current.avatarInitials, 3).toUpperCase();
  const autoInitials = displayName
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]?.toUpperCase() || '')
    .join('');

  return {
    ...current,
    displayName,
    locale: patch.locale === 'ar' || patch.locale === 'en' ? patch.locale : current.locale,
    timezone: sanitizePlainText(patch.timezone ?? current.timezone, 64) || 'Asia/Aden',
    avatarInitials: initialsRaw || autoInitials || 'U',
    notifications: {
      email: patch.notifications?.email ?? current.notifications.email,
      capa: patch.notifications?.capa ?? current.notifications.capa,
      delivery: patch.notifications?.delivery ?? current.notifications.delivery,
      quietHoursEnabled:
        patch.notifications?.quietHoursEnabled ?? current.notifications.quietHoursEnabled ?? false,
    },
    updatedAt: new Date().toISOString(),
  };
}

export function getProfileStorageKey(tenantSlug: string, userId: string): string {
  const t = (tenantSlug || 'apex').toLowerCase().replace(/[^a-z0-9_-]/g, '_');
  const u = (userId || 'anon').toLowerCase().replace(/[^a-z0-9_@.-]/g, '_');
  return `wts_profile::${t}::${u}`;
}

export function loadLocalUserProfile(fallback: UserProfileRecord): UserProfileRecord {
  if (typeof window === 'undefined') return fallback;
  try {
    const raw = window.localStorage.getItem(getProfileStorageKey(fallback.tenantSlug, fallback.userId));
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<UserProfileRecord>;
    return sanitizeProfilePatch(fallback, parsed);
  } catch {
    return fallback;
  }
}

export function saveLocalUserProfile(profile: UserProfileRecord): void {
  if (typeof window === 'undefined') return;
  try {
    // Never persist passwords or auth tokens in localStorage — UI profile preferences only.
    const safeCopy: UserProfileRecord = {
      userId: profile.userId,
      tenantSlug: profile.tenantSlug,
      role: profile.role,
      displayName: profile.displayName,
      email: profile.email,
      locale: profile.locale,
      timezone: profile.timezone,
      avatarInitials: profile.avatarInitials,
      notifications: profile.notifications,
      sessionVersion: profile.sessionVersion,
      updatedAt: profile.updatedAt,
    };
    window.localStorage.setItem(
      getProfileStorageKey(profile.tenantSlug, profile.userId),
      JSON.stringify(safeCopy),
    );
  } catch {
    // ignore storage errors
  }
}

export function createResetManager() {
  const buckets = new Map<string, number[]>();
  const tokens = new Map<string, ResetTokenSandboxRecord>();

  function randomToken(): string {
    const bytes = new Uint8Array(24);
    if (typeof globalThis.crypto !== 'undefined' && globalThis.crypto.getRandomValues) {
      globalThis.crypto.getRandomValues(bytes);
    } else {
      for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
    }
    return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  }

  return {
    requestReset(params: {
      tenantSlug: string;
      host: string;
      email: string;
      knownEmails: string[];
      nowMs?: number;
    }): { ok: boolean; rateLimited?: boolean; message: string; issuedRecord?: ResetTokenSandboxRecord } {
      const now = params.nowMs ?? Date.now();
      const key = `${params.tenantSlug}:${params.host}:${params.email.trim().toLowerCase()}`;
      const history = (buckets.get(key) || []).filter((ts) => now - ts < RESET_WINDOW_MS);
      if (history.length >= RESET_MAX_REQUESTS) {
        return {
          ok: false,
          rateLimited: true,
          message: 'Too many reset requests. Please try again shortly.',
        };
      }
      history.push(now);
      buckets.set(key, history);

      const genericMessage =
        'If an account matches that email on this workspace, a single-use reset link has been issued.';
      const cleanEmail = params.email.trim().toLowerCase();
      const matched = params.knownEmails.some((e) => e.trim().toLowerCase() === cleanEmail);
      if (!matched) {
        return { ok: true, message: genericMessage };
      }

      const rec: ResetTokenSandboxRecord = {
        tokenId: `rst-${randomToken().slice(0, 10)}`,
        token: randomToken(),
        tenantSlug: params.tenantSlug.toLowerCase(),
        host: params.host.toLowerCase(),
        email: cleanEmail,
        expiresAtMs: now + RESET_TOKEN_TTL_MS,
      };
      tokens.set(rec.token, rec);
      return { ok: true, message: genericMessage, issuedRecord: rec };
    },

    confirmReset(params: {
      tenantSlug: string;
      host: string;
      token: string;
      newPassword: string;
      nowMs?: number;
    }): { ok: boolean; status: number; error?: string } {
      const now = params.nowMs ?? Date.now();
      const rec = tokens.get(params.token.trim());
      if (!rec) {
        return { ok: false, status: 400, error: 'Invalid or expired reset token.' };
      }
      if (rec.tenantSlug !== params.tenantSlug.toLowerCase() || rec.host !== params.host.toLowerCase()) {
        return { ok: false, status: 403, error: 'Reset token is not valid for this workspace host.' };
      }
      if (rec.usedAtMs) {
        return { ok: false, status: 409, error: 'Reset token has already been used.' };
      }
      if (now > rec.expiresAtMs) {
        return { ok: false, status: 410, error: 'Reset token has expired.' };
      }
      const strength = evaluatePasswordStrength(params.newPassword);
      if (!strength.valid) {
        return { ok: false, status: 400, error: 'Password does not meet strong security requirements.' };
      }
      rec.usedAtMs = now;
      return { ok: true, status: 200 };
    },
  };
}

export function getOfflineQueueKey(tenantSlug: string, role: WtsPortalRole): string {
  return `wts_offline_q::${tenantSlug.toLowerCase()}::${role}`;
}

export function loadOfflineQueue(tenantSlug: string, role: WtsPortalRole): OfflineQueueItem[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(getOfflineQueueKey(tenantSlug, role));
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as OfflineQueueItem[]) : [];
  } catch {
    return [];
  }
}

export function saveOfflineQueue(tenantSlug: string, role: WtsPortalRole, items: OfflineQueueItem[]): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(getOfflineQueueKey(tenantSlug, role), JSON.stringify(items.slice(0, 50)));
  } catch {
    // ignore quota errors
  }
}
