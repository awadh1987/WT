/**
 * Centralized Real-Time Cross-Screen & Cross-Portal Workspace Sync Bus.
 * Uses an in-tab listener registry + BroadcastChannel('wts-workspace-sync')
 * with a safe no-op fallback in non-browser/SSR/test runtimes.
 */

export type WorkspaceSyncDomain =
  | 'all'
  | 'clients'
  | 'subcontractors'
  | 'facilities'
  | 'beneficiaries'
  | 'water_sources'
  | 'budget_lines'
  | 'rate_lines'
  | 'lta_rates'
  | 'deliveries'
  | 'waybills'
  | 'invoices'
  | 'accounting_gl'
  | 'users'
  | 'branding';

export interface WorkspaceSyncEvent {
  id: string;
  domains: WorkspaceSyncDomain[];
  source: string;
  timestamp: string;
  originTabId: string;
}

type SyncListener = (event: WorkspaceSyncEvent) => void;

const CHANNEL_NAME = 'wts-workspace-sync';
const TAB_ID = `tab-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

const listeners = new Set<SyncListener>();
let channel: BroadcastChannel | null = null;
let channelInitialized = false;

function ensureChannel(): BroadcastChannel | null {
  if (channelInitialized) return channel;
  channelInitialized = true;
  if (typeof window !== 'undefined' && typeof BroadcastChannel !== 'undefined') {
    try {
      channel = new BroadcastChannel(CHANNEL_NAME);
      const maybeUnref = channel as unknown as { unref?: () => void };
      if (typeof maybeUnref.unref === 'function') {
        maybeUnref.unref();
      }
      channel.onmessage = (msg: MessageEvent<WorkspaceSyncEvent>) => {
        const evt = msg.data;
        if (!evt || !Array.isArray(evt.domains) || evt.originTabId === TAB_ID) return;
        for (const fn of listeners) {
          try {
            fn(evt);
          } catch {
            // Isolate subscriber failures
          }
        }
      };
    } catch {
      channel = null;
    }
  }
  return channel;
}

export function notifyWorkspaceMutated(
  domains: WorkspaceSyncDomain | WorkspaceSyncDomain[],
  source = 'workspace',
): WorkspaceSyncEvent {
  const normalized = Array.isArray(domains) ? domains : [domains];
  const evt: WorkspaceSyncEvent = {
    id: `sync-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
    domains: normalized.length > 0 ? normalized : ['all'],
    source,
    timestamp: new Date().toISOString(),
    originTabId: TAB_ID,
  };

  for (const fn of listeners) {
    try {
      fn(evt);
    } catch {
      // Isolate subscriber failures
    }
  }

  const bc = ensureChannel();
  if (bc) {
    try {
      bc.postMessage(evt);
    } catch {
      // Ignore closed/unsupported channel errors
    }
  }
  return evt;
}

export function subscribeWorkspaceSync(listener: SyncListener): () => void {
  ensureChannel();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function resetWorkspaceSyncForTests(): void {
  listeners.clear();
}
