import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import {
  BrandVisualIdentity,
  BrandedProcessingOverlay,
  BrandedToastStack,
  GlobalNetworkBanner,
  ProcessingMode,
  ProcessingOverlayState,
  ToastItem,
} from '../components/ui/BrandedProcessingOverlay';
import { extractRequestId } from '../utils/draftQueue';

export interface ProcessingTaskOptions {
  label: string;
  title?: string;
  mode?: ProcessingMode;
  delayShowMs?: number;
  minVisibleMs?: number;
  timeoutMs?: number;
  successMessage?: string;
  successMorphMs?: number;
  toastOnSuccess?: boolean;
  allowEscape?: boolean;
}

interface ActiveTaskEntry {
  id: string;
  label: string;
  title?: string;
  mode: ProcessingMode;
  delayShowMs: number;
  minVisibleMs: number;
  timeoutMs: number;
  allowEscape: boolean;
  startedAt: number;
  shownAt?: number;
  stepText?: string;
  percent?: number;
  retryFn?: () => Promise<unknown>;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MIN_VISIBLE_MS = 280;
const DEFAULT_SUCCESS_MORPH_MS = 420;
const DEFAULT_TOAST_MS = 4_000;

/**
 * Pure, reference-counted processing feedback coordinator.
 * Exported so unit tests can deterministically verify overlapping queues,
 * anti-flicker `delayShowMs`, `minVisibleMs`, timeout recovery, and error X-Request-ID surfacing.
 */
export class ProcessingFeedbackStore {
  private tasks = new Map<string, ActiveTaskEntry>();
  private delayTimer: ReturnType<typeof setTimeout> | null = null;
  private hideTimer: ReturnType<typeof setTimeout> | null = null;
  private timeoutTimer: ReturnType<typeof setTimeout> | null = null;
  private lastRetryFn: (() => Promise<unknown>) | null = null;
  private listeners = new Set<() => void>();
  private counter = 0;

  private state: ProcessingOverlayState = {
    visible: false,
    mode: 'blocking',
    status: 'idle',
    label: '',
    allowEscape: false,
    canRetry: false,
  };

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getSnapshot(): ProcessingOverlayState {
    return this.state;
  }

  getActiveTaskCount(): number {
    return this.tasks.size;
  }

  private emit(): void {
    for (const fn of this.listeners) fn();
  }

  private clearTimers(): void {
    if (this.delayTimer) {
      clearTimeout(this.delayTimer);
      this.delayTimer = null;
    }
    if (this.hideTimer) {
      clearTimeout(this.hideTimer);
      this.hideTimer = null;
    }
    if (this.timeoutTimer) {
      clearTimeout(this.timeoutTimer);
      this.timeoutTimer = null;
    }
  }

  private getTopTask(): ActiveTaskEntry | undefined {
    const list = Array.from(this.tasks.values());
    if (list.length === 0) return undefined;
    // Blocking tasks always take visual priority over subtle ones
    const blocking = list.filter((t) => t.mode === 'blocking');
    return blocking.length > 0 ? blocking[blocking.length - 1] : list[list.length - 1];
  }

  private armTimeout(task: ActiveTaskEntry): void {
    if (this.timeoutTimer) clearTimeout(this.timeoutTimer);
    if (!task.timeoutMs || task.timeoutMs <= 0) return;
    this.timeoutTimer = setTimeout(() => {
      if (this.tasks.size === 0) return;
      this.tasks.clear();
      this.clearTimers();
      this.state = {
        visible: true,
        mode: 'blocking',
        status: 'timeout',
        title: task.title,
        label: task.label,
        errorMessage: 'Request timed out after 30s. Please check your connection and retry.',
        allowEscape: true,
        canRetry: Boolean(this.lastRetryFn),
      };
      this.emit();
    }, task.timeoutMs);
  }

  show(
    label: string,
    opts: Omit<ProcessingTaskOptions, 'label'> & { retryFn?: () => Promise<unknown> } = {},
  ): string {
    this.counter += 1;
    const id = `task-${this.counter}`;
    const mode: ProcessingMode = opts.mode ?? 'blocking';
    const delayShowMs = opts.delayShowMs ?? (mode === 'subtle' ? 120 : 0);
    const minVisibleMs = opts.minVisibleMs ?? DEFAULT_MIN_VISIBLE_MS;
    const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const allowEscape = opts.allowEscape ?? mode === 'subtle';

    if (this.hideTimer) {
      clearTimeout(this.hideTimer);
      this.hideTimer = null;
    }

    const entry: ActiveTaskEntry = {
      id,
      label,
      title: opts.title,
      mode,
      delayShowMs,
      minVisibleMs,
      timeoutMs,
      allowEscape,
      startedAt: Date.now(),
      retryFn: opts.retryFn,
    };
    if (opts.retryFn) {
      this.lastRetryFn = opts.retryFn;
    }
    this.tasks.set(id, entry);

    const top = this.getTopTask()!;
    this.armTimeout(top);

    const reveal = () => {
      const currentTop = this.getTopTask();
      if (!currentTop) return;
      if (!currentTop.shownAt) currentTop.shownAt = Date.now();
      this.state = {
        visible: true,
        mode: currentTop.mode,
        status: 'running',
        title: currentTop.title,
        label: currentTop.label,
        stepText: currentTop.stepText,
        percent: currentTop.percent,
        startedAt: currentTop.startedAt,
        allowEscape: currentTop.allowEscape,
        canRetry: false,
      };
      this.emit();
    };

    if (this.state.visible && this.state.status === 'running') {
      reveal();
    } else if (delayShowMs <= 0) {
      if (this.delayTimer) {
        clearTimeout(this.delayTimer);
        this.delayTimer = null;
      }
      reveal();
    } else if (!this.delayTimer) {
      this.delayTimer = setTimeout(() => {
        this.delayTimer = null;
        if (this.tasks.size > 0) reveal();
      }, delayShowMs);
    }

    return id;
  }

  setProgress(stepText: string, percent?: number, taskId?: string): void {
    const target = taskId ? this.tasks.get(taskId) : this.getTopTask();
    if (!target) return;
    target.stepText = stepText;
    if (percent !== undefined) target.percent = percent;
    if (this.state.visible && this.state.status === 'running') {
      this.state = {
        ...this.state,
        stepText: target.stepText,
        percent: target.percent,
      };
      this.emit();
    }
  }

  hide(
    taskId?: string,
    completion?: {
      status?: 'success' | 'error';
      message?: string;
      requestId?: string | null;
      successMorphMs?: number;
    },
  ): void {
    const finishing = taskId ? this.tasks.get(taskId) : this.getTopTask();
    if (taskId) {
      this.tasks.delete(taskId);
    } else if (finishing) {
      this.tasks.delete(finishing.id);
    }

    // If another overlapping task is still active, keep overlay visible for it!
    if (this.tasks.size > 0) {
      const nextTop = this.getTopTask()!;
      this.armTimeout(nextTop);
      if (this.state.visible && this.state.status === 'running') {
        this.state = {
          ...this.state,
          mode: nextTop.mode,
          title: nextTop.title,
          label: nextTop.label,
          stepText: nextTop.stepText,
          percent: nextTop.percent,
          allowEscape: nextTop.allowEscape,
        };
        this.emit();
      }
      return;
    }

    // Last active task finished
    if (this.delayTimer) {
      clearTimeout(this.delayTimer);
      this.delayTimer = null;
    }
    if (this.timeoutTimer) {
      clearTimeout(this.timeoutTimer);
      this.timeoutTimer = null;
    }

    // Error state: always unlock cleanly & show recoverable error with X-Request-ID
    if (completion?.status === 'error') {
      const msg = completion.message || 'Operation failed.';
      this.state = {
        visible: true,
        mode: 'blocking',
        status: 'error',
        title: finishing?.title,
        label: finishing?.label || '',
        errorMessage: msg,
        requestId: completion.requestId || extractRequestId(msg),
        allowEscape: true,
        canRetry: Boolean(finishing?.retryFn || this.lastRetryFn),
      };
      this.emit();
      return;
    }

    // If delayShowMs prevented it from ever appearing, suppress flicker completely!
    if (!this.state.visible) {
      this.state = {
        visible: false,
        mode: 'blocking',
        status: 'idle',
        label: '',
        allowEscape: false,
        canRetry: false,
      };
      this.emit();
      return;
    }

    const shownAt = finishing?.shownAt || finishing?.startedAt || Date.now();
    const minVis = finishing?.minVisibleMs ?? DEFAULT_MIN_VISIBLE_MS;
    const elapsedShown = Date.now() - shownAt;
    const waitMin = Math.max(0, minVis - elapsedShown);

    const finalizeClose = () => {
      if (this.tasks.size > 0) return;
      if (completion?.status === 'success' && finishing?.mode === 'blocking') {
        const morphMs = completion.successMorphMs ?? DEFAULT_SUCCESS_MORPH_MS;
        this.state = {
          ...this.state,
          status: 'success',
          label: completion.message || finishing.label,
          allowEscape: true,
        };
        this.emit();
        this.hideTimer = setTimeout(() => {
          this.hideTimer = null;
          if (this.tasks.size > 0) return;
          this.state = {
            visible: false,
            mode: 'blocking',
            status: 'idle',
            label: '',
            allowEscape: false,
            canRetry: false,
          };
          this.emit();
        }, morphMs);
      } else {
        this.state = {
          visible: false,
          mode: 'blocking',
          status: 'idle',
          label: '',
          allowEscape: false,
          canRetry: false,
        };
        this.emit();
      }
    };

    if (waitMin > 0) {
      this.hideTimer = setTimeout(() => {
        this.hideTimer = null;
        finalizeClose();
      }, waitMin);
    } else {
      finalizeClose();
    }
  }

  dismiss(): void {
    this.tasks.clear();
    this.clearTimers();
    this.state = {
      visible: false,
      mode: 'blocking',
      status: 'idle',
      label: '',
      allowEscape: false,
      canRetry: false,
    };
    this.emit();
  }

  async retryLast(): Promise<void> {
    const fn = this.lastRetryFn;
    if (!fn) {
      this.dismiss();
      return;
    }
    this.dismiss();
    await fn();
  }

  async runWithFeedback<T>(
    promiseOrFn: Promise<T> | (() => Promise<T>),
    opts: ProcessingTaskOptions,
    onToast?: (toast: Omit<ToastItem, 'id'>) => void,
  ): Promise<T> {
    const executor = typeof promiseOrFn === 'function' ? promiseOrFn : () => promiseOrFn;
    const retryFn =
      typeof promiseOrFn === 'function'
        ? () => this.runWithFeedback(promiseOrFn, opts, onToast)
        : undefined;

    const taskId = this.show(opts.label, { ...opts, retryFn });
    try {
      const result = await executor();
      this.hide(taskId, {
        status: opts.successMessage ? 'success' : undefined,
        message: opts.successMessage,
        successMorphMs: opts.successMorphMs,
      });
      if (opts.successMessage && opts.toastOnSuccess !== false && onToast) {
        onToast({
          type: 'success',
          message: opts.successMessage,
        });
      }
      return result;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err || 'Operation failed.');
      const reqId = extractRequestId(message);
      this.hide(taskId, {
        status: 'error',
        message,
        requestId: reqId,
      });
      throw err;
    }
  }
}

interface ProcessingFeedbackContextValue {
  runWithFeedback: <T>(
    promiseOrFn: Promise<T> | (() => Promise<T>),
    opts: ProcessingTaskOptions,
  ) => Promise<T>;
  showProcessing: (label: string, opts?: Omit<ProcessingTaskOptions, 'label'>) => string;
  hideProcessing: (taskId?: string) => void;
  setProgress: (stepText: string, percent?: number, taskId?: string) => void;
  setBrandContext: (brand: BrandVisualIdentity) => void;
  notifyToast: (toast: Omit<ToastItem, 'id'>) => void;
  reportServer5xx: () => void;
  clearServer5xx: () => void;
  brand: BrandVisualIdentity;
}

const ProcessingFeedbackContext = createContext<ProcessingFeedbackContextValue | null>(null);

export const ProcessingFeedbackProvider: React.FC<{
  children: React.ReactNode;
  initialBrand?: BrandVisualIdentity;
}> = ({
  children,
  initialBrand = {
    brandName: 'WTS ERP',
    logoUrl: '/assets/wts_logo.png',
    primaryColor: '#1B54B2',
    accentColor: '#14B8A6',
  },
}) => {
  const storeRef = useRef<ProcessingFeedbackStore | null>(null);
  if (!storeRef.current) {
    storeRef.current = new ProcessingFeedbackStore();
  }

  const [overlayState, setOverlayState] = useState<ProcessingOverlayState>(() =>
    storeRef.current!.getSnapshot(),
  );
  const [brand, setBrand] = useState<BrandVisualIdentity>(initialBrand);
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const toastTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());

  const [offline, setOffline] = useState(
    typeof navigator === 'undefined' ? false : !navigator.onLine,
  );
  const [consecutive5xx, setConsecutive5xx] = useState(0);

  useEffect(() => {
    const store = storeRef.current!;
    return store.subscribe(() => {
      setOverlayState(store.getSnapshot());
    });
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onOffline = () => setOffline(true);
    const onOnline = () => {
      setOffline(false);
      setConsecutive5xx(0);
    };
    window.addEventListener('offline', onOffline);
    window.addEventListener('online', onOnline);
    return () => {
      window.removeEventListener('offline', onOffline);
      window.removeEventListener('online', onOnline);
    };
  }, []);

  const dismissToast = useCallback((id: string) => {
    const existing = toastTimersRef.current.get(id);
    if (existing) {
      clearTimeout(existing);
      toastTimersRef.current.delete(id);
    }
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const scheduleToastDismiss = useCallback(
    (id: string, ms: number) => {
      const prev = toastTimersRef.current.get(id);
      if (prev) clearTimeout(prev);
      const t = setTimeout(() => {
        toastTimersRef.current.delete(id);
        setToasts((list) => list.filter((item) => item.id !== id));
      }, ms);
      toastTimersRef.current.set(id, t);
    },
    [],
  );

  const notifyToast = useCallback(
    (toast: Omit<ToastItem, 'id'>) => {
      const id = `toast-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      const duration = toast.durationMs ?? DEFAULT_TOAST_MS;
      setToasts((prev) => [...prev.slice(-3), { ...toast, id, durationMs: duration }]);
      scheduleToastDismiss(id, duration);
    },
    [scheduleToastDismiss],
  );

  const handleToastPauseChange = useCallback(
    (id: string, paused: boolean) => {
      if (paused) {
        const timer = toastTimersRef.current.get(id);
        if (timer) {
          clearTimeout(timer);
          toastTimersRef.current.delete(id);
        }
      } else {
        scheduleToastDismiss(id, 2500);
      }
    },
    [scheduleToastDismiss],
  );

  const runWithFeedback = useCallback(
    <T,>(promiseOrFn: Promise<T> | (() => Promise<T>), opts: ProcessingTaskOptions) => {
      return storeRef.current!.runWithFeedback(promiseOrFn, opts, notifyToast);
    },
    [notifyToast],
  );

  const showProcessing = useCallback(
    (label: string, opts?: Omit<ProcessingTaskOptions, 'label'>) => {
      return storeRef.current!.show(label, opts);
    },
    [],
  );

  const hideProcessing = useCallback((taskId?: string) => {
    storeRef.current!.hide(taskId);
  }, []);

  const setProgress = useCallback((stepText: string, percent?: number, taskId?: string) => {
    storeRef.current!.setProgress(stepText, percent, taskId);
  }, []);

  const setBrandContext = useCallback((next: BrandVisualIdentity) => {
    setBrand((prev) => {
      if (
        prev.brandName === next.brandName &&
        prev.logoUrl === next.logoUrl &&
        prev.primaryColor === next.primaryColor &&
        prev.accentColor === next.accentColor
      ) {
        return prev;
      }
      return next;
    });
  }, []);

  const reportServer5xx = useCallback(() => {
    setConsecutive5xx((c) => c + 1);
  }, []);

  const clearServer5xx = useCallback(() => {
    setConsecutive5xx(0);
  }, []);

  const handleReconnect = useCallback(async () => {
    try {
      const res = await fetch('/health', { cache: 'no-store', signal: AbortSignal.timeout(5000) });
      if (res.ok) {
        setOffline(false);
        setConsecutive5xx(0);
        notifyToast({ type: 'success', message: 'Connection restored.' });
      }
    } catch {
      setOffline(true);
    }
  }, [notifyToast]);

  const value = useMemo<ProcessingFeedbackContextValue>(
    () => ({
      runWithFeedback,
      showProcessing,
      hideProcessing,
      setProgress,
      setBrandContext,
      notifyToast,
      reportServer5xx,
      clearServer5xx,
      brand,
    }),
    [
      runWithFeedback,
      showProcessing,
      hideProcessing,
      setProgress,
      setBrandContext,
      notifyToast,
      reportServer5xx,
      clearServer5xx,
      brand,
    ],
  );

  return (
    <ProcessingFeedbackContext.Provider value={value}>
      <GlobalNetworkBanner
        offline={offline}
        serverDegraded={consecutive5xx >= 2}
        onReconnect={() => void handleReconnect()}
      />
      {children}
      <BrandedProcessingOverlay
        state={overlayState}
        brand={brand}
        onDismiss={() => storeRef.current?.dismiss()}
        onRetry={() => void storeRef.current?.retryLast()}
      />
      <BrandedToastStack
        toasts={toasts}
        onDismiss={dismissToast}
        onPauseChange={handleToastPauseChange}
      />
    </ProcessingFeedbackContext.Provider>
  );
};

export function useProcessingFeedback(): ProcessingFeedbackContextValue {
  const ctx = useContext(ProcessingFeedbackContext);
  if (!ctx) {
    // Graceful no-op fallback if rendered outside provider in isolated unit tests
    return {
      runWithFeedback: async (promiseOrFn) =>
        typeof promiseOrFn === 'function' ? promiseOrFn() : promiseOrFn,
      showProcessing: () => 'noop',
      hideProcessing: () => {},
      setProgress: () => {},
      setBrandContext: () => {},
      notifyToast: () => {},
      reportServer5xx: () => {},
      clearServer5xx: () => {},
      brand: { brandName: 'WTS ERP', logoUrl: '/assets/wts_logo.png', primaryColor: '#1B54B2' },
    };
  }
  return ctx;
}
