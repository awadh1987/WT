import { useCallback, useEffect, useRef, useState } from 'react';

export const SESSION_EXPIRED_EVENT = 'wts:session-expired';

export function emitSessionExpired(detail?: { scope?: 'tenant' | 'platform'; reason?: string }): void {
  if (typeof window === 'undefined') return;
  try {
    window.dispatchEvent(new CustomEvent(SESSION_EXPIRED_EVENT, { detail }));
  } catch {
    // ignore in restricted environments
  }
}

export function createIdempotencyKey(prefix: string): string {
  const safePrefix = prefix.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 24) || 'req';
  let rand = '';
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    rand = globalThis.crypto.randomUUID().replace(/-/g, '');
  } else {
    rand = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`;
  }
  return `${safePrefix}-${rand}`.slice(0, 120);
}

export function formatApiError(status: number, detail?: string, requestId?: string | null): string {
  const cleanDetail = (detail || '').trim();
  let base = cleanDetail;
  if (!base) {
    if (status === 409) {
      base = 'Conflict: this record was already processed or modified by another request.';
    } else if (status === 429) {
      base = 'Too many requests. Please pause briefly and try again.';
    } else if (status === 401) {
      base = 'Your session expired. Please sign in again.';
    } else if (status === 403) {
      base = 'You are not authorized to perform this action.';
    } else if (status === 0) {
      base = 'Network error or request timed out. Please check your connection.';
    } else {
      base = `Request failed (HTTP ${status}).`;
    }
  } else if (status === 409 && !base.toLowerCase().includes('conflict')) {
    base = `Conflict (409): ${base}`;
  } else if (status === 429 && !base.toLowerCase().includes('too many')) {
    base = `Rate limited (429): ${base}`;
  }
  return requestId ? `${base} [Ref: ${requestId}]` : base;
}

/**
 * Pure per-key async lock + sequence token + AbortController manager.
 * Prevents double-click duplicate mutations synchronously (immune to React render batching)
 * and discards stale out-of-order responses.
 */
export class AsyncLockController {
  private readonly activeKeys = new Set<string>();
  private readonly controllers = new Map<string, AbortController>();
  private readonly sequences = new Map<string, number>();

  isLocked(key: string): boolean {
    return this.activeKeys.has(key);
  }

  getActiveKeys(): string[] {
    return Array.from(this.activeKeys);
  }

  async run<T>(
    key: string,
    task: (ctx: { signal: AbortSignal; idempotencyKey: string; sequence: number }) => Promise<T> | T,
    options?: {
      idempotencyKey?: string;
      abortPrevious?: boolean;
      onStateChange?: (keys: string[]) => void;
    },
  ): Promise<{ executed: true; value: T; stale: boolean } | { executed: false; value?: never; stale: false }> {
    if (options?.abortPrevious) {
      const prev = this.controllers.get(key);
      if (prev) prev.abort();
      this.activeKeys.delete(key);
    } else if (this.activeKeys.has(key)) {
      return { executed: false, stale: false };
    }

    const seq = (this.sequences.get(key) ?? 0) + 1;
    this.sequences.set(key, seq);

    const ac = new AbortController();
    this.controllers.set(key, ac);
    this.activeKeys.add(key);
    options?.onStateChange?.(this.getActiveKeys());

    const idemKey = options?.idempotencyKey || createIdempotencyKey(key);
    try {
      const value = await task({ signal: ac.signal, idempotencyKey: idemKey, sequence: seq });
      const stale = this.sequences.get(key) !== seq || ac.signal.aborted;
      return { executed: true, value, stale };
    } finally {
      if (this.sequences.get(key) === seq) {
        this.activeKeys.delete(key);
        this.controllers.delete(key);
        options?.onStateChange?.(this.getActiveKeys());
      }
    }
  }

  abortAll(): void {
    for (const ac of this.controllers.values()) {
      ac.abort();
    }
    this.controllers.clear();
    this.activeKeys.clear();
  }
}

export function useAsyncLock() {
  const controllerRef = useRef<AsyncLockController | null>(null);
  if (!controllerRef.current) {
    controllerRef.current = new AsyncLockController();
  }
  const [lockedKeys, setLockedKeys] = useState<string[]>([]);

  useEffect(() => {
    const ctrl = controllerRef.current;
    return () => {
      ctrl?.abortAll();
    };
  }, []);

  const isLocked = useCallback((key: string) => lockedKeys.includes(key), [lockedKeys]);

  const runLocked = useCallback(
    async <T,>(
      key: string,
      task: (ctx: { signal: AbortSignal; idempotencyKey: string; sequence: number }) => Promise<T> | T,
      options?: { idempotencyKey?: string; abortPrevious?: boolean },
    ) => {
      return controllerRef.current!.run(key, task, {
        ...options,
        onStateChange: setLockedKeys,
      });
    },
    [],
  );

  return {
    isLocked,
    anyLocked: lockedKeys.length > 0,
    lockedKeys,
    runLocked,
  };
}

/**
 * Warns before closing/refreshing the browser tab when a critical form has unsaved edits.
 */
export function useUnsavedChangesGuard(isDirty: boolean): void {
  useEffect(() => {
    if (!isDirty || typeof window === 'undefined') return;
    const handler = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', handler);
    return () => window.removeEventListener('beforeunload', handler);
  }, [isDirty]);
}

/**
 * Bounded safe retry with exponential backoff strictly for idempotent GET requests.
 */
export async function fetchGetWithRetry(
  url: string,
  init: RequestInit = {},
  maxRetries = 2,
): Promise<Response> {
  const method = (init.method || 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') {
    throw new Error('fetchGetWithRetry is restricted to idempotent GET/HEAD requests.');
  }
  let lastErr: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      const res = await fetch(url, {
        ...init,
        method,
        signal: init.signal ?? AbortSignal.timeout(10000),
      });
      if (res.status < 500 || attempt === maxRetries) {
        return res;
      }
    } catch (err) {
      lastErr = err;
      if (attempt === maxRetries) throw err;
    }
    await new Promise((r) => setTimeout(r, 250 * 2 ** attempt));
  }
  throw lastErr instanceof Error ? lastErr : new Error('GET request failed after retries.');
}
