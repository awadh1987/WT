/**
 * Offline / Flaky-Connection Local Draft Queue & X-Request-ID Extraction Helper.
 * - Persists unsent form drafts in localStorage scoped to (tenantSlug, formKey).
 * - Always cleared on successful submission AND on user logout (zero stale credential/PII retention).
 * - Broadcasts `wts:drafts-updated` so OfflineQueueBanner reflects live "Pending Sync" count.
 */

export const DRAFTS_UPDATED_EVENT = 'wts:drafts-updated';
const DRAFT_PREFIX = 'wts_pending_draft:';

export interface PendingFormDraft<T = Record<string, unknown>> {
  key: string;
  tenantSlug: string;
  formKey: string;
  label: string;
  payload: T;
  savedAt: string;
}

function buildStorageKey(tenantSlug: string, formKey: string): string {
  const safeTenant = (tenantSlug || 'default').replace(/[^a-zA-Z0-9_-]/g, '');
  const safeForm = (formKey || 'form').replace(/[^a-zA-Z0-9_:-]/g, '');
  return `${DRAFT_PREFIX}${safeTenant}:${safeForm}`;
}

function emitDraftsUpdated(): void {
  if (typeof window === 'undefined') return;
  try {
    window.dispatchEvent(new CustomEvent(DRAFTS_UPDATED_EVENT));
  } catch {
    // ignore in restricted environments
  }
}

export function saveFormDraft<T = Record<string, unknown>>(params: {
  tenantSlug: string;
  formKey: string;
  label: string;
  payload: T;
}): PendingFormDraft<T> {
  const key = buildStorageKey(params.tenantSlug, params.formKey);
  const record: PendingFormDraft<T> = {
    key,
    tenantSlug: params.tenantSlug,
    formKey: params.formKey,
    label: params.label,
    payload: params.payload,
    savedAt: new Date().toISOString(),
  };
  if (typeof window !== 'undefined' && window.localStorage) {
    try {
      window.localStorage.setItem(key, JSON.stringify(record));
    } catch {
      // storage quota exceeded or disabled
    }
  }
  emitDraftsUpdated();
  return record;
}

export function loadFormDraft<T = Record<string, unknown>>(
  tenantSlug: string,
  formKey: string,
): PendingFormDraft<T> | null {
  if (typeof window === 'undefined' || !window.localStorage) return null;
  const key = buildStorageKey(tenantSlug, formKey);
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as PendingFormDraft<T>;
    if (!parsed || typeof parsed !== 'object' || !parsed.payload) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function clearFormDraft(tenantSlug: string, formKey: string): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    window.localStorage.removeItem(buildStorageKey(tenantSlug, formKey));
  } catch {
    // ignore
  }
  emitDraftsUpdated();
}

export function listPendingFormDrafts(tenantSlug?: string): PendingFormDraft[] {
  if (typeof window === 'undefined' || !window.localStorage) return [];
  const results: PendingFormDraft[] = [];
  const targetPrefix = tenantSlug
    ? `${DRAFT_PREFIX}${tenantSlug.replace(/[^a-zA-Z0-9_-]/g, '')}:`
    : DRAFT_PREFIX;
  try {
    for (let i = 0; i < window.localStorage.length; i += 1) {
      const k = window.localStorage.key(i);
      if (!k || !k.startsWith(targetPrefix)) continue;
      const raw = window.localStorage.getItem(k);
      if (!raw) continue;
      try {
        const parsed = JSON.parse(raw) as PendingFormDraft;
        if (parsed && parsed.formKey) results.push(parsed);
      } catch {
        // ignore corrupt draft entry
      }
    }
  } catch {
    return [];
  }
  return results.sort((a, b) => b.savedAt.localeCompare(a.savedAt));
}

export function clearAllFormDrafts(tenantSlug?: string): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  const targetPrefix = tenantSlug
    ? `${DRAFT_PREFIX}${tenantSlug.replace(/[^a-zA-Z0-9_-]/g, '')}:`
    : DRAFT_PREFIX;
  try {
    const keys: string[] = [];
    for (let i = 0; i < window.localStorage.length; i += 1) {
      const k = window.localStorage.key(i);
      if (k && k.startsWith(targetPrefix)) keys.push(k);
    }
    for (const k of keys) {
      window.localStorage.removeItem(k);
    }
  } catch {
    // ignore
  }
  emitDraftsUpdated();
}

export function extractRequestId(errorMessage: string | null | undefined): string | null {
  if (!errorMessage) return null;
  const match = errorMessage.match(/\[Ref:\s*([A-Za-z0-9._-]{4,64})\]/i);
  return match ? match[1] : null;
}
