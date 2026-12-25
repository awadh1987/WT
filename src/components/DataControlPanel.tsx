import { FormEvent, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArchiveRestore,
  CheckCircle2,
  Download,
  Edit3,
  FileDiff,
  History,
  Lock,
  Plus,
  RefreshCw,
  Scale,
  Search,
  Settings2,
  ShieldCheck,
  Trash2,
  Upload,
  X,
  XCircle,
} from 'lucide-react';
import {
  AccountingPeriodLock,
  AmendmentRecord,
  CurrencyCode,
  FxRegime,
  OperationalItem,
  OperationalItemStatus,
  OperationalItemType,
  TenantErpSettings,
  WaybillReconciliationRow,
} from '../types/erp';
import {
  DEFAULT_FX_RATES_MAP,
  convertCurrencyToUsd,
  convertUsdToCurrency,
  formatCurrencyAmount,
  resolveFxRate,
} from '../utils/fxAndWallets';
import { clearFormDraft, loadFormDraft, saveFormDraft } from '../utils/draftQueue';
import { createIdempotencyKey, formatApiError, useAsyncLock } from '../hooks/useAsyncLock';
import { useI18n } from '../i18n/I18nContext';
import { useProcessingFeedback } from '../context/ProcessingFeedbackContext';
import { ActionButton } from './ActionButton';
import { RequestIdErrorBanner } from './OfflineQueueBanner';

const ITEM_TYPE_LABELS: Record<OperationalItemType, { en: string; ar: string }> = {
  lta_item: { en: 'LTA Rate Item', ar: 'بند تسعيرة LTA' },
  facility: { en: 'Facility / Site', ar: 'منشأة / مرفق صحي' },
  water_source: { en: 'Water Source', ar: 'مصدر مياه' },
  tank_capacity: { en: 'Tank Capacity', ar: 'سعة صهريج' },
  dispatch_line_item: { en: 'Dispatch Line Item', ar: 'بند رحلة / إرسالية' },
  invoice_item: { en: 'Invoice Item', ar: 'بند فاتورة' },
};

const ITEM_STATUS_LABELS: Record<OperationalItemStatus, { en: string; ar: string }> = {
  draft: { en: 'Draft', ar: 'مسودة' },
  active: { en: 'Active', ar: 'نشط' },
  settled: { en: 'Settled', ar: 'تمت التسوية' },
  invoiced: { en: 'Invoiced', ar: 'مفوتر' },
  archived: { en: 'Archived', ar: 'مؤرشف' },
};

const CANONICAL_UNITS: Array<{ value: string; en: string; ar: string }> = [
  { value: 'm³', en: 'm³ (Cubic Meter)', ar: 'م³ (متر مكعب)' },
  { value: 'Liter', en: 'Liter', ar: 'لتر' },
  { value: 'Trip', en: 'Trip', ar: 'رحلة' },
  { value: 'KM', en: 'KM (Kilometer)', ar: 'كم (كيلومتر)' },
  { value: 'Month', en: 'Month', ar: 'شهر' },
  { value: 'Unit', en: 'Unit', ar: 'وحدة' },
  { value: 'Day', en: 'Day', ar: 'يوم' },
];

const YYYY_MM_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

function normalizeUnitValue(raw?: string): string {
  const trimmed = (raw || '').trim();
  if (!trimmed || trimmed.toLowerCase() === 'm3') return 'm³';
  return trimmed;
}

interface DataControlPanelProps {
  tenantSlug: string;
  readOnly?: boolean;
  initialItems?: OperationalItem[];
  onRefreshExternal?: () => void;
}

type DcFetchResult<T> =
  | { ok: true; data: T; error?: never; status?: number }
  | { ok: false; data?: never; error: string; status: number };

async function dcFetch<T>(
  url: string,
  options: RequestInit & { idempotencyKey?: string } = {},
): Promise<DcFetchResult<T>> {
  try {
    const method = (options.method || 'GET').toUpperCase();
    const { idempotencyKey, ...rest } = options;
    const headers: Record<string, string> = {
      Accept: 'application/json',
      ...(rest.body ? { 'Content-Type': 'application/json' } : {}),
      ...(method !== 'GET' ? { 'X-Requested-With': 'XMLHttpRequest' } : {}),
      ...(method === 'POST' ? { 'Idempotency-Key': idempotencyKey || createIdempotencyKey(url) } : {}),
      ...((rest.headers as Record<string, string>) || {}),
    };
    const res = await fetch(url, {
      ...rest,
      method,
      credentials: 'include',
      headers,
      signal: rest.signal ?? AbortSignal.timeout(15000),
    });
    const reqId = res.headers.get('x-request-id') || undefined;
    const text = await res.text();
    let parsed: Record<string, unknown> = {};
    if (text) {
      try {
        parsed = JSON.parse(text) as Record<string, unknown>;
      } catch {
        parsed = {};
      }
    }
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        error: formatApiError(res.status, parsed.detail ? String(parsed.detail) : undefined, reqId || (parsed.request_id ? String(parsed.request_id) : undefined)),
      };
    }
    return { ok: true, data: parsed as unknown as T };
  } catch {
    return { ok: false, status: 0, error: formatApiError(0, 'Network error contacting Data Control API.') };
  }
}

export function DataControlPanel({
  tenantSlug,
  readOnly = false,
  initialItems,
}: DataControlPanelProps) {
  const { locale, t } = useI18n();
  const isAr = locale === 'ar';
  const { isLocked, runLocked } = useAsyncLock();
  const { runWithFeedback, setProgress } = useProcessingFeedback();

  const [panelTab, setPanelTab] = useState<'catalog' | 'approvals' | 'reconciliation' | 'governance'>('catalog');
  const [displayCurrency, setDisplayCurrency] = useState<CurrencyCode>('USD');
  const [displayRegime, setDisplayRegime] = useState<FxRegime>('SANAA');
  const [fxRateMap, setFxRateMap] = useState<Record<string, number>>(DEFAULT_FX_RATES_MAP);

  const [items, setItems] = useState<OperationalItem[]>(initialItems || []);
  const [pendingAmendments, setPendingAmendments] = useState<AmendmentRecord[]>([]);
  const [reconciliation, setReconciliation] = useState<{
    tolerance_pct: number;
    tolerance_m3: number;
    mismatch_count: number;
    rows: WaybillReconciliationRow[];
  } | null>(null);
  const [periods, setPeriods] = useState<AccountingPeriodLock[]>([]);
  const [erpSettings, setErpSettings] = useState<TenantErpSettings | null>(null);

  const [searchQ, setSearchQ] = useState('');
  const [typeFilter, setTypeFilter] = useState<string>('all');
  const [statusFilter, setStatusFilter] = useState<string>('all');
  const [showDeleted, setShowDeleted] = useState(false);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);

  const [loading, setLoading] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Modals / Drawers
  const [showCreate, setShowCreate] = useState(false);
  const [editTarget, setEditTarget] = useState<OperationalItem | null>(null);
  const [amendTarget, setAmendTarget] = useState<OperationalItem | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<OperationalItem | null>(null);
  const [historyData, setHistoryData] = useState<{
    item: OperationalItem;
    amendments: AmendmentRecord[];
    audit_events: Array<{ id: string; actor_role: string; action: string; reason?: string; created_at: string }>;
  } | null>(null);
  const [showImport, setShowImport] = useState(false);

  // Create form state
  const [cType, setCType] = useState<OperationalItemType>('lta_item');
  const [cCode, setCCode] = useState('');
  const [cName, setCName] = useState('');
  const [cNameAr, setCNameAr] = useState('');
  const [cUnit, setCUnit] = useState('m³');
  const [cQty, setCQty] = useState('100');
  const [cUnitPrice, setCUnitPrice] = useState('1.50');
  const [cCurrency, setCCurrency] = useState<CurrencyCode>('USD');
  const [cRegime, setCRegime] = useState<FxRegime>('STANDARD');
  const [cStatus, setCStatus] = useState<OperationalItemStatus>('active');
  const [cPeriod, setCPeriod] = useState(new Date().toISOString().slice(0, 7));
  const [bulkDeleteOpen, setBulkDeleteOpen] = useState(false);
  const [bulkDeleteReason, setBulkDeleteReason] = useState('');

  // Quick edit form state
  const [eName, setEName] = useState('');
  const [eNameAr, setENameAr] = useState('');
  const [eUnit, setEUnit] = useState('');
  const [eDesc, setEDesc] = useState('');

  // Amend drawer state
  const [aName, setAName] = useState('');
  const [aQty, setAQty] = useState('');
  const [aUnitPrice, setAUnitPrice] = useState('');
  const [aCurrency, setACurrency] = useState<CurrencyCode>('USD');
  const [aRegime, setARegime] = useState<FxRegime>('SANAA');
  const [aReason, setAReason] = useState('');
  const [aSupervisorOverride, setASupervisorOverride] = useState('');

  // Delete modal state
  const [deleteReason, setDeleteReason] = useState('');

  // Import dry-run state
  const [importCsvText, setImportCsvText] = useState(
    'item_type,code,name,name_ar,unit,qty,unit_price,currency,fx_regime,accounting_period\nlta_item,LTA-ADN-01,Aden Hospital Water Supply,توريد مياه مستشفى عدن,m3,500,1.25,USD,STANDARD,2026-12',
  );
  const [importPreview, setImportPreview] = useState<{
    total_rows: number;
    valid_rows: number;
    invalid_rows: number;
    preview: Array<{ row_index: number; code: string; name: string; valid: boolean; errors: string[]; amount_usd_equivalent?: number }>;
  } | null>(null);

  // Governance form state
  const [closePeriodInput, setClosePeriodInput] = useState(new Date().toISOString().slice(0, 7));
  const [closePeriodReason, setClosePeriodReason] = useState('Monthly accounting close');
  const [tolPctInput, setTolPctInput] = useState('2.0');
  const [tolM3Input, setTolM3Input] = useState('0.5');
  const [dualThreshInput, setDualThreshInput] = useState('5000');

  async function loadAll() {
    if (readOnly && initialItems) return;
    setLoading(true);
    setError(null);
    const qs = new URLSearchParams();
    if (searchQ.trim()) qs.set('q', searchQ.trim());
    if (typeFilter !== 'all') qs.set('item_type', typeFilter);
    if (statusFilter !== 'all') qs.set('status', statusFilter);
    if (showDeleted) qs.set('include_deleted', 'true');

    const [itemsRes, fxRes, recRes, perRes, setRes] = await Promise.all([
      dcFetch<{ items: OperationalItem[]; pending_amendments: AmendmentRecord[] }>(`/api/data-control/items?${qs.toString()}`),
      dcFetch<{ rate_map: Record<string, number>; default_currency?: CurrencyCode; default_fx_regime?: FxRegime }>('/api/fx-rates/current'),
      dcFetch<{ tolerance_pct: number; tolerance_m3: number; mismatch_count: number; rows: WaybillReconciliationRow[] }>('/api/admin/reconciliation/waybill-vs-invoice'),
      dcFetch<{ periods: AccountingPeriodLock[] }>('/api/admin/accounting-periods'),
      dcFetch<TenantErpSettings>('/api/admin/erp-settings'),
    ]);
    if (itemsRes.ok) {
      setItems(itemsRes.data.items || []);
      setPendingAmendments(itemsRes.data.pending_amendments || []);
    } else if (itemsRes.status !== 0) {
      setError(itemsRes.error);
    }
    if (fxRes.ok && fxRes.data.rate_map) {
      setFxRateMap((prev) => ({ ...prev, ...fxRes.data.rate_map }));
    }
    if (recRes.ok) setReconciliation(recRes.data);
    if (perRes.ok) setPeriods(perRes.data.periods || []);
    if (setRes.ok) {
      setErpSettings(setRes.data);
      setTolPctInput(String(setRes.data.reconciliation_tolerance_pct));
      setTolM3Input(String(setRes.data.reconciliation_tolerance_m3));
      setDualThreshInput(String(setRes.data.dual_approval_threshold_usd));
    }
    setLoading(false);
  }

  useEffect(() => {
    void loadAll();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [typeFilter, statusFilter, showDeleted]);

  // Unified Escape-to-dismiss for all DataControlPanel modals & drawers (locked while a mutation is in-flight)
  useEffect(() => {
    const anyModalOpen =
      showCreate ||
      Boolean(editTarget) ||
      Boolean(amendTarget) ||
      Boolean(deleteTarget) ||
      Boolean(historyData) ||
      showImport ||
      bulkDeleteOpen;
    if (!anyModalOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (
        isLocked('create-item') ||
        isLocked('edit-item') ||
        isLocked('amend-item') ||
        isLocked('delete-item') ||
        isLocked('bulk-delete') ||
        isLocked('import-commit')
      ) {
        return;
      }
      e.preventDefault();
      if (historyData) setHistoryData(null);
      else if (deleteTarget) setDeleteTarget(null);
      else if (bulkDeleteOpen) setBulkDeleteOpen(false);
      else if (amendTarget) setAmendTarget(null);
      else if (editTarget) setEditTarget(null);
      else if (showImport) setShowImport(false);
      else if (showCreate) setShowCreate(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [showCreate, editTarget, amendTarget, deleteTarget, historyData, showImport, bulkDeleteOpen, isLocked]);

  // Autosave create draft locally when modal is open
  useEffect(() => {
    if (!showCreate || (!cCode.trim() && !cName.trim())) return;
    saveFormDraft({
      tenantSlug,
      formKey: 'data-control:create-item',
      label: isAr ? 'مسودة بند تشغيلي جديد' : 'New Operational Item Draft',
      payload: { cType, cCode, cName, cNameAr, cUnit, cQty, cUnitPrice, cCurrency, cRegime, cStatus, cPeriod },
    });
  }, [showCreate, tenantSlug, isAr, cType, cCode, cName, cNameAr, cUnit, cQty, cUnitPrice, cCurrency, cRegime, cStatus, cPeriod]);

  function openCreateModal() {
    const saved = loadFormDraft<Record<string, string>>(tenantSlug, 'data-control:create-item');
    if (saved?.payload) {
      const savedCur = (saved.payload.cCurrency as CurrencyCode) || 'USD';
      setCType((saved.payload.cType as OperationalItemType) || 'lta_item');
      setCCode(saved.payload.cCode || '');
      setCName(saved.payload.cName || '');
      setCNameAr(saved.payload.cNameAr || '');
      setCUnit(normalizeUnitValue(saved.payload.cUnit));
      setCQty(saved.payload.cQty || '100');
      setCUnitPrice(saved.payload.cUnitPrice || '1.50');
      setCCurrency(savedCur);
      setCRegime(
        savedCur === 'YER'
          ? saved.payload.cRegime === 'ADEN'
            ? 'ADEN'
            : 'SANAA'
          : 'STANDARD',
      );
      if (saved.payload.cPeriod && YYYY_MM_RE.test(saved.payload.cPeriod)) {
        setCPeriod(saved.payload.cPeriod);
      }
    }
    setShowCreate(true);
  }

  function handleCreateCurrencyChange(nextCur: CurrencyCode) {
    setCCurrency(nextCur);
    if (nextCur === 'YER') {
      setCRegime((prev) => (prev === 'ADEN' ? 'ADEN' : 'SANAA'));
    } else {
      setCRegime('STANDARD');
    }
  }

  function handleAmendCurrencyChange(nextCur: CurrencyCode) {
    setACurrency(nextCur);
    if (nextCur === 'YER') {
      setARegime((prev) => (prev === 'ADEN' ? 'ADEN' : 'SANAA'));
    } else {
      setARegime('STANDARD');
    }
  }

  function openEditModal(item: OperationalItem) {
    if (item.status === 'settled' || item.status === 'invoiced') {
      openAmendDrawer(item);
      return;
    }
    setEditTarget(item);
    setEName(item.name);
    setENameAr(item.name_ar || '');
    setEUnit(normalizeUnitValue(item.unit));
    setEDesc(item.description || '');
  }

  function openAmendDrawer(item: OperationalItem) {
    const cur = (item.currency as CurrencyCode) || 'USD';
    setAmendTarget(item);
    setAName(item.name);
    setAQty(String(item.qty));
    setAUnitPrice(String(item.unit_price));
    setACurrency(cur);
    setARegime(cur === 'YER' ? (item.fx_regime === 'ADEN' ? 'ADEN' : 'SANAA') : 'STANDARD');
    setAReason('');
    setASupervisorOverride('');
  }

  async function handleCreateItem(e: FormEvent) {
    e.preventDefault();
    const cleanCode = cCode.trim().toUpperCase();
    const cleanName = cName.trim();
    const parsedQty = Number(cQty);
    const parsedPrice = Number(cUnitPrice);
    if (cleanCode.length < 2) {
      setError(isAr ? 'كود البند مطلوب (حرفان على الأقل).' : 'Item code is required (at least 2 characters).');
      return;
    }
    if (cleanName.length < 2) {
      setError(isAr ? 'اسم البند بالإنجليزية مطلوب.' : 'Item Name (EN) is required.');
      return;
    }
    if (!Number.isFinite(parsedQty) || parsedQty < 0) {
      setError(isAr ? 'الكمية يجب أن تكون رقماً غير سالب.' : 'Quantity must be a valid non-negative number.');
      return;
    }
    if (!Number.isFinite(parsedPrice) || parsedPrice < 0) {
      setError(isAr ? 'سعر الوحدة يجب أن يكون رقماً غير سالب.' : 'Unit price must be a valid non-negative number.');
      return;
    }
    if (cPeriod && !YYYY_MM_RE.test(cPeriod)) {
      setError(isAr ? 'صيغة الفترة يجب أن تكون YYYY-MM.' : 'Accounting period must use YYYY-MM format.');
      return;
    }
    await runLocked('dc-create', async ({ idempotencyKey }) => {
      setError(null);
      setNotice(null);
      try {
        const created = await runWithFeedback(
          async () => {
            const res = await dcFetch<OperationalItem>('/api/data-control/items', {
              method: 'POST',
              idempotencyKey,
              body: JSON.stringify({
                item_type: cType,
                code: cleanCode,
                name: cleanName,
                name_ar: cNameAr.trim() || undefined,
                unit: normalizeUnitValue(cUnit),
                qty: parsedQty,
                unit_price: parsedPrice,
                currency: cCurrency,
                fx_regime: cCurrency === 'YER' ? (cRegime === 'ADEN' ? 'ADEN' : 'SANAA') : 'STANDARD',
                status: cStatus,
                accounting_period: cPeriod,
              }),
            });
            if (!res.ok) {
              if (res.status === 409) {
                throw new Error(
                  isAr
                    ? `تعذر الإنشاء (409): كود البند ${cleanCode} مستخدم بالفعل أو الفترة المحاسبية مغلقة.`
                    : `Conflict (409): Item code ${cleanCode} already exists or the accounting period is locked. ${res.error}`,
                );
              }
              throw new Error(res.error);
            }
            return res.data;
          },
          {
            label: t('feedback.saving'),
            mode: 'blocking',
            delayShowMs: 0,
            successMessage: isAr ? `تم إنشاء البند ${cleanCode}` : `Created item ${cleanCode}`,
          },
        );
        clearFormDraft(tenantSlug, 'data-control:create-item');
        setShowCreate(false);
        setCCode('');
        setCName('');
        setCNameAr('');
        setNotice(
          isAr
            ? `تم إنشاء البند ${created.code} (الإصدار v${created.version}).`
            : `Created item ${created.code} (v${created.version}).`,
        );
        await loadAll();
      } catch (err) {
        setError(err instanceof Error ? err.message : isAr ? 'تعذر إنشاء البند.' : 'Unable to create item.');
      }
    });
  }

  async function handleSaveEdit(e: FormEvent) {
    e.preventDefault();
    if (!editTarget) return;
    await runLocked(`dc-edit:${editTarget.id}`, async () => {
      setError(null);
      setNotice(null);
      try {
        const updated = await runWithFeedback(
          async () => {
            const res = await dcFetch<OperationalItem>(`/api/data-control/items/${encodeURIComponent(editTarget.id)}`, {
              method: 'PATCH',
              body: JSON.stringify({
                version: editTarget.version,
                name: eName.trim(),
                name_ar: eNameAr.trim() || null,
                unit: eUnit.trim() || editTarget.unit,
                description: eDesc.trim() || null,
              }),
            });
            if (!res.ok) throw new Error(res.error);
            return res.data;
          },
          {
            label: t('feedback.saving'),
            mode: 'blocking',
            delayShowMs: 0,
            successMessage: `Updated ${editTarget.code}`,
          },
        );
        setEditTarget(null);
        setNotice(`Updated metadata for ${updated.code} (now v${updated.version}).`);
        await loadAll();
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Unable to update item.');
      }
    });
  }

  async function handleSubmitAmend(e: FormEvent) {
    e.preventDefault();
    if (!amendTarget) return;
    await runLocked(`dc-amend:${amendTarget.id}`, async ({ idempotencyKey }) => {
      setError(null);
      setNotice(null);
      try {
        const data = await runWithFeedback(
          async () => {
            const res = await dcFetch<{ item: OperationalItem; amendment: AmendmentRecord; dual_approval_pending: boolean }>(
              `/api/data-control/items/${encodeURIComponent(amendTarget.id)}/amend`,
              {
                method: 'POST',
                idempotencyKey,
                body: JSON.stringify({
                  version: amendTarget.version,
                  reason: aReason.trim(),
                  name: aName.trim(),
                  qty: Number(aQty),
                  unit_price: Number(aUnitPrice),
                  currency: aCurrency,
                  fx_regime: aCurrency === 'YER' ? aRegime : 'STANDARD',
                  supervisor_override_reason: aSupervisorOverride.trim() || undefined,
                }),
              },
            );
            if (!res.ok) throw new Error(res.error);
            return res.data;
          },
          {
            label: t('feedback.amending'),
            mode: 'blocking',
            delayShowMs: 0,
            successMessage: `Recorded amendment for ${amendTarget.code}`,
          },
        );
        setAmendTarget(null);
        setNotice(
          data.dual_approval_pending
            ? `High-value amendment queued for Maker-Checker second approval (delta $${data.amendment.delta_usd_equivalent.toFixed(2)}).`
            : `Formal amendment recorded for ${data.item.code} (v${data.item.version}).`,
        );
        await loadAll();
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Unable to amend item.');
      }
    });
  }

  async function handleDecideAmendment(amendmentId: string, decision: 'approve' | 'reject', overrideReason?: string) {
    await runLocked(`dc-approve:${amendmentId}`, async ({ idempotencyKey }) => {
      setError(null);
      setNotice(null);
      try {
        await runWithFeedback(
          async () => {
            const res = await dcFetch(`/api/data-control/amendments/${encodeURIComponent(amendmentId)}/approve`, {
              method: 'POST',
              idempotencyKey,
              body: JSON.stringify({ decision, supervisor_override_reason: overrideReason || undefined }),
            });
            if (!res.ok) throw new Error(res.error);
          },
          {
            label: t('feedback.amending'),
            mode: 'blocking',
            delayShowMs: 0,
            successMessage: `Amendment ${decision === 'approve' ? 'approved' : 'rejected'}`,
          },
        );
        setNotice(`Amendment ${decision === 'approve' ? 'approved and applied' : 'rejected'}.`);
        await loadAll();
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Unable to decide amendment.');
      }
    });
  }

  async function handleSoftDelete(e: FormEvent) {
    e.preventDefault();
    if (!deleteTarget) return;
    await runLocked(`dc-del:${deleteTarget.id}`, async ({ idempotencyKey }) => {
      setError(null);
      setNotice(null);
      try {
        const deleted = await runWithFeedback(
          async () => {
            const res = await dcFetch<OperationalItem>(
              `/api/data-control/items/${encodeURIComponent(deleteTarget.id)}/soft-delete`,
              {
                method: 'POST',
                idempotencyKey,
                body: JSON.stringify({ version: deleteTarget.version, reason: deleteReason.trim() }),
              },
            );
            if (!res.ok) throw new Error(res.error);
            return res.data;
          },
          {
            label: t('feedback.deleting'),
            mode: 'blocking',
            delayShowMs: 0,
            successMessage: `Soft-deleted ${deleteTarget.code}`,
          },
        );
        setDeleteTarget(null);
        setDeleteReason('');
        setNotice(`Soft-deleted ${deleted.code}. Can be restored at any time while period is open.`);
        await loadAll();
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Unable to soft-delete item.');
      }
    });
  }

  async function handleRestore(item: OperationalItem) {
    await runLocked(`dc-restore:${item.id}`, async ({ idempotencyKey }) => {
      setError(null);
      setNotice(null);
      try {
        const restored = await runWithFeedback(
          async () => {
            const res = await dcFetch<OperationalItem>(
              `/api/data-control/items/${encodeURIComponent(item.id)}/restore`,
              {
                method: 'POST',
                idempotencyKey,
                body: JSON.stringify({ version: item.version, reason: 'Restored via Data Control Panel' }),
              },
            );
            if (!res.ok) throw new Error(res.error);
            return res.data;
          },
          {
            label: t('feedback.restoring'),
            mode: 'blocking',
            delayShowMs: 0,
            successMessage: `Restored ${item.code}`,
          },
        );
        setNotice(`Restored ${restored.code} (v${restored.version}).`);
        await loadAll();
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Unable to restore item.');
      }
    });
  }

  async function openHistory(item: OperationalItem) {
    try {
      const data = await runWithFeedback(
        async () => {
          const res = await dcFetch<{
            item: OperationalItem;
            amendments: AmendmentRecord[];
            audit_events: Array<{ id: string; actor_role: string; action: string; reason?: string; created_at: string }>;
          }>(`/api/data-control/items/${encodeURIComponent(item.id)}/history`);
          if (!res.ok) throw new Error(res.error);
          return res.data;
        },
        {
          label: t('feedback.loadingWindow'),
          mode: 'subtle',
          delayShowMs: 120,
          allowEscape: true,
        },
      );
      setHistoryData(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load history.');
    }
  }

  function parseCsvRows(csvText: string): Array<Record<string, string>> {
    const lines = csvText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (lines.length < 2) return [];
    const headers = lines[0].split(',').map((h) => h.trim());
    return lines.slice(1).map((line) => {
      const cols = line.split(',').map((c) => c.trim());
      const obj: Record<string, string> = {};
      headers.forEach((h, i) => {
        obj[h] = cols[i] ?? '';
      });
      return obj;
    });
  }

  async function handleRunImport(dryRun: boolean) {
    await runLocked(`dc-import:${dryRun}`, async ({ idempotencyKey }) => {
      setError(null);
      const rows = parseCsvRows(importCsvText);
      if (rows.length === 0) {
        setError('Provide at least one CSV data row under the header row.');
        return;
      }
      try {
        const data = await runWithFeedback(
          async () => {
            setProgress(dryRun ? 'Validating CSV rows...' : `Importing ${rows.length} row(s)...`, 35);
            const res = await dcFetch<{
              total_rows: number;
              valid_rows: number;
              invalid_rows: number;
              preview: Array<{ row_index: number; code: string; name: string; valid: boolean; errors: string[]; amount_usd_equivalent?: number }>;
              created_count: number;
            }>('/api/data-control/items/import', {
              method: 'POST',
              idempotencyKey,
              body: JSON.stringify({ dry_run: dryRun, rows }),
            });
            setProgress('Finalizing catalog...', 90);
            if (!res.ok) throw new Error(res.error);
            return res.data;
          },
          {
            label: dryRun ? 'Running import dry-run validation...' : t('feedback.syncingExcel'),
            mode: dryRun ? 'subtle' : 'blocking',
            delayShowMs: dryRun ? 100 : 0,
            successMessage: dryRun ? undefined : `Imported ${rows.length} operational item(s)`,
          },
        );
        setImportPreview(data);
        if (!dryRun) {
          setNotice(`Imported ${data.created_count} operational item(s) successfully.`);
          setShowImport(false);
          await loadAll();
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Import failed.');
      }
    });
  }

  async function handleSaveGovernanceSettings(e: FormEvent) {
    e.preventDefault();
    const tolPct = Number(tolPctInput);
    const tolM3 = Number(tolM3Input);
    const dualUsd = Number(dualThreshInput);
    if (!Number.isFinite(tolPct) || tolPct < 0 || !Number.isFinite(tolM3) || tolM3 < 0 || !Number.isFinite(dualUsd) || dualUsd < 0) {
      setError(isAr ? 'يرجى إدخال قيم رقمية غير سالبة لحدود الضوابط.' : 'Enter valid non-negative numbers for guardrail thresholds.');
      return;
    }
    await runLocked('dc-save-settings', async () => {
      setError(null);
      setNotice(null);
      try {
        const saved = await runWithFeedback(
          async () => {
            const res = await dcFetch<TenantErpSettings>('/api/admin/erp-settings', {
              method: 'PATCH',
              body: JSON.stringify({
                default_currency: displayCurrency,
                default_fx_regime: displayRegime,
                reconciliation_tolerance_pct: tolPct,
                reconciliation_tolerance_m3: tolM3,
                dual_approval_threshold_usd: dualUsd,
              }),
            });
            if (!res.ok) throw new Error(res.error);
            return res.data;
          },
          {
            label: t('feedback.saving'),
            mode: 'blocking',
            delayShowMs: 0,
            successMessage: isAr ? 'تم حفظ ضوابط النظام بنجاح' : 'Saved ERP guardrails & FX defaults',
          },
        );
        setErpSettings(saved);
        setNotice(isAr ? 'تم حفظ ضوابط المطابقة والعملة الافتراضية.' : 'Saved ERP guardrails & FX defaults.');
      } catch (err) {
        setError(err instanceof Error ? err.message : isAr ? 'تعذر حفظ الضوابط.' : 'Unable to save guardrails.');
      }
    });
  }

  async function handleClosePeriod(e: FormEvent) {
    e.preventDefault();
    if (!YYYY_MM_RE.test(closePeriodInput)) {
      setError(isAr ? 'اختر فترة محاسبية صالحة (YYYY-MM).' : 'Select a valid accounting period (YYYY-MM).');
      return;
    }
    const cleanReason = closePeriodReason.trim();
    if (cleanReason.length < 3) {
      setError(isAr ? 'سبب إغلاق الفترة مطلوب (3 أحرف على الأقل).' : 'Period close reason is required (at least 3 characters).');
      return;
    }
    await runLocked('dc-close-period', async ({ idempotencyKey }) => {
      setError(null);
      setNotice(null);
      try {
        await runWithFeedback(
          async () => {
            const res = await dcFetch(`/api/admin/accounting-periods/${encodeURIComponent(closePeriodInput)}/close`, {
              method: 'POST',
              idempotencyKey,
              body: JSON.stringify({ reason: cleanReason }),
            });
            if (!res.ok) throw new Error(res.error);
          },
          {
            label: t('feedback.saving'),
            mode: 'blocking',
            delayShowMs: 0,
            successMessage: isAr ? `تم إغلاق الفترة ${closePeriodInput}` : `Closed period ${closePeriodInput}`,
          },
        );
        setNotice(
          isAr
            ? `تم إغلاق الفترة المحاسبية ${closePeriodInput}. أصبحت التعديلات والحذف في هذا الشهر مقفلة.`
            : `Closed accounting period ${closePeriodInput}. Edits/deletes in this month are now locked.`,
        );
        await loadAll();
      } catch (err) {
        setError(err instanceof Error ? err.message : isAr ? 'تعذر إغلاق الفترة.' : 'Unable to close period.');
      }
    });
  }

  function handleExportSelectedCsv() {
    const chosen = displayedItems.filter((it) => selectedIds.includes(it.id));
    if (chosen.length === 0) return;
    const headers = ['item_type', 'code', 'name', 'name_ar', 'unit', 'qty', 'unit_price', 'currency', 'fx_regime', 'amount_usd_equivalent', 'status', 'version', 'accounting_period'];
    const esc = (v: unknown) => {
      const s = String(v ?? '');
      return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const csv = [
      headers.join(','),
      ...chosen.map((it) =>
        [
          it.item_type,
          it.code,
          it.name,
          it.name_ar ?? '',
          it.unit,
          it.qty,
          it.unit_price,
          it.currency,
          it.fx_regime,
          it.amount_usd_equivalent,
          it.status,
          it.version,
          it.accounting_period ?? '',
        ]
          .map(esc)
          .join(','),
      ),
    ].join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${tenantSlug}-selected-items-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
    setNotice(isAr ? `تم تصدير ${chosen.length} بنداً محدداً إلى CSV.` : `Exported ${chosen.length} selected item(s) to CSV.`);
  }

  async function handleBulkSoftDelete(e: FormEvent) {
    e.preventDefault();
    const reason = bulkDeleteReason.trim();
    if (reason.length < 3) {
      setError(isAr ? 'سبب الحذف الجماعي مطلوب (3 أحرف على الأقل).' : 'Bulk delete reason is required (at least 3 characters).');
      return;
    }
    const targets = items.filter((it) => selectedIds.includes(it.id) && !it.deleted_at);
    if (targets.length === 0) {
      setBulkDeleteOpen(false);
      return;
    }
    await runLocked('dc-bulk-del', async () => {
      setError(null);
      setNotice(null);
      const failures: string[] = [];
      let deletedCount = 0;
      await runWithFeedback(
        async () => {
          for (let i = 0; i < targets.length; i++) {
            const it = targets[i];
            setProgress(
              isAr ? `جاري حذف ${it.code} (${i + 1}/${targets.length})...` : `Soft-deleting ${it.code} (${i + 1}/${targets.length})...`,
              Math.round(((i + 1) / targets.length) * 100),
            );
            const res = await dcFetch<OperationalItem>(
              `/api/data-control/items/${encodeURIComponent(it.id)}/soft-delete`,
              {
                method: 'POST',
                body: JSON.stringify({ version: it.version, reason }),
              },
            );
            if (res.ok) deletedCount += 1;
            else failures.push(`${it.code}: ${res.error}`);
          }
        },
        {
          label: t('feedback.deleting'),
          mode: 'blocking',
          delayShowMs: 0,
        },
      );
      setBulkDeleteOpen(false);
      setBulkDeleteReason('');
      setSelectedIds([]);
      if (deletedCount > 0) {
        setNotice(
          isAr
            ? `تم الحذف الناعم لـ ${deletedCount} بنداً بنجاح.`
            : `Soft-deleted ${deletedCount} item(s) successfully.`,
        );
      }
      if (failures.length > 0) {
        setError(failures.join(' | '));
      }
      await loadAll();
    });
  }

  const displayedItems = useMemo(() => {
    const q = searchQ.trim().toLowerCase();
    return items.filter((it) => {
      if (!q) return true;
      return (
        it.code.toLowerCase().includes(q) ||
        it.name.toLowerCase().includes(q) ||
        (it.name_ar || '').toLowerCase().includes(q)
      );
    });
  }, [items, searchQ]);

  const amendPreviewDeltaUsd = useMemo(() => {
    if (!amendTarget) return 0;
    const qty = Number(aQty) || 0;
    const price = Number(aUnitPrice) || 0;
    const reg: FxRegime = aCurrency === 'YER' ? aRegime : 'STANDARD';
    const nextUsd = convertCurrencyToUsd(qty * price, aCurrency, reg, fxRateMap);
    return Math.round((nextUsd - amendTarget.amount_usd_equivalent) * 100) / 100;
  }, [amendTarget, aQty, aUnitPrice, aCurrency, aRegime, fxRateMap]);

  const dualThreshold = erpSettings?.dual_approval_threshold_usd ?? 5000;
  const amendExceedsDualThreshold = Math.abs(amendPreviewDeltaUsd) >= dualThreshold && dualThreshold > 0;

  function formatInDisplayCurrency(amountUsd: number): string {
    const reg: FxRegime = displayCurrency === 'YER' ? displayRegime : 'STANDARD';
    const conv = convertUsdToCurrency(amountUsd, displayCurrency, reg, fxRateMap);
    return formatCurrencyAmount(conv, displayCurrency);
  }

  return (
    <div className="space-y-6">
      {/* Header & Currency Switcher */}
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-800 pb-4">
        <div>
          <h2 className="text-xl font-semibold text-slate-50 flex items-center gap-2">
            <FileDiff className="w-5 h-5 text-sky-400" aria-hidden="true" />
            <span>
              {readOnly
                ? isAr ? 'مستعرض كتالوج البنود (للقراءة فقط)' : 'Cross-Tenant Catalog Inspector (Read-Only)'
                : isAr ? 'لوحة التحكم بالبنود والكميات والأسعار' : 'Item / Name / Qty Data Control Panel'}
            </span>
          </h2>
          <p className="text-xs text-slate-400 mt-1">
            {isAr
              ? 'إنشاء وتعديل وتصحيح رسمي بسجل فروقات تدقيقي، حذف ناعم واستعادة، مطابقة الفواتير وإغلاق الفترات المحاسبية.'
              : 'Create, edit metadata, formally amend qty/price/currency with immutable audit diffs, soft-delete/restore, reconcile waybills, and enforce period locks.'}
          </p>
        </div>

        {/* Display Currency + Regime Switcher */}
        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex rounded-md bg-[#0F172A] border border-slate-700 p-0.5 text-xs">
            {(['USD', 'YER', 'SAR'] as CurrencyCode[]).map((cur) => (
              <button
                key={cur}
                type="button"
                onClick={() => setDisplayCurrency(cur)}
                className={`px-2.5 py-1 rounded font-mono font-semibold ${
                  displayCurrency === cur ? 'bg-sky-600 text-white' : 'text-slate-400 hover:text-white'
                }`}
              >
                {cur}
              </button>
            ))}
          </div>
          {displayCurrency === 'YER' && (
            <select
              value={displayRegime}
              onChange={(e) => setDisplayRegime(e.target.value as FxRegime)}
              className="px-2.5 py-1.5 text-xs font-mono bg-[#0F172A] border border-slate-700 rounded-md text-slate-200"
            >
              <option value="SANAA">SANAA ({resolveFxRate('YER', 'SANAA', fxRateMap)}/$)</option>
              <option value="ADEN">ADEN ({resolveFxRate('YER', 'ADEN', fxRateMap)}/$)</option>
              <option value="STANDARD">STANDARD ({resolveFxRate('YER', 'STANDARD', fxRateMap)}/$)</option>
            </select>
          )}
          {!readOnly && (
            <button
              type="button"
              onClick={() => void loadAll()}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs rounded-md border border-slate-700 bg-[#0F172A] text-slate-200 hover:text-white"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
              {isAr ? 'تحديث' : 'Refresh'}
            </button>
          )}
        </div>
      </div>

      {/* Sub-Tabs */}
      {!readOnly && (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap gap-1.5 bg-[#0F172A] border border-slate-800 rounded-lg p-1 text-xs">
            <button
              type="button"
              onClick={() => setPanelTab('catalog')}
              className={`px-3 py-1.5 rounded-md font-medium ${panelTab === 'catalog' ? 'bg-sky-600 text-white' : 'text-slate-300 hover:text-white'}`}
            >
              {isAr ? 'كتالوج البنود' : 'Operational Items'} ({items.length})
            </button>
            <button
              type="button"
              onClick={() => setPanelTab('approvals')}
              className={`px-3 py-1.5 rounded-md font-medium inline-flex items-center gap-1.5 ${panelTab === 'approvals' ? 'bg-sky-600 text-white' : 'text-slate-300 hover:text-white'}`}
            >
              <ShieldCheck className="w-3.5 h-3.5" />
              {isAr ? 'الموافقة المزدوجة' : 'Maker-Checker Approvals'}
              {pendingAmendments.length > 0 && (
                <span className="px-1.5 py-0.2 rounded-full bg-amber-500/20 text-amber-200 font-mono text-[10px]">
                  {pendingAmendments.length}
                </span>
              )}
            </button>
            <button
              type="button"
              onClick={() => setPanelTab('reconciliation')}
              className={`px-3 py-1.5 rounded-md font-medium inline-flex items-center gap-1.5 ${panelTab === 'reconciliation' ? 'bg-sky-600 text-white' : 'text-slate-300 hover:text-white'}`}
            >
              <Scale className="w-3.5 h-3.5" />
              {isAr ? 'مطابقة الإرساليات والفواتير' : 'Waybill vs Invoice'}
              {reconciliation && reconciliation.mismatch_count > 0 && (
                <span className="px-1.5 py-0.2 rounded-full bg-red-500/25 text-red-200 font-mono text-[10px]">
                  {reconciliation.mismatch_count}
                </span>
              )}
            </button>
            <button
              type="button"
              onClick={() => setPanelTab('governance')}
              className={`px-3 py-1.5 rounded-md font-medium inline-flex items-center gap-1.5 ${panelTab === 'governance' ? 'bg-sky-600 text-white' : 'text-slate-300 hover:text-white'}`}
            >
              <Settings2 className="w-3.5 h-3.5" />
              {isAr ? 'إغلاق الفترات والضوابط' : 'Period Locks & Guardrails'}
            </button>
          </div>

          {panelTab === 'catalog' && (
            <div className="flex flex-wrap items-center gap-2">
              <a
                href={`/api/data-control/items/export?include_deleted=${showDeleted ? 'true' : 'false'}${typeFilter !== 'all' ? `&item_type=${encodeURIComponent(typeFilter)}` : ''}`}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs rounded-md border border-slate-700 bg-[#0F172A] text-slate-200 hover:text-white"
              >
                <Download className="w-3.5 h-3.5" />
                {isAr ? 'تصدير CSV' : 'Export CSV'}
              </a>
              <button
                type="button"
                onClick={() => {
                  setImportPreview(null);
                  setShowImport(true);
                }}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs rounded-md border border-slate-700 bg-[#0F172A] text-slate-200 hover:text-white"
              >
                <Upload className="w-3.5 h-3.5" />
                {isAr ? 'استيراد مع معاينة' : 'Import (Dry-Run)'}
              </button>
              <button
                type="button"
                onClick={openCreateModal}
                className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium text-white rounded-md"
                style={{ backgroundColor: 'var(--brand-primary)' }}
              >
                <Plus className="w-3.5 h-3.5" />
                {isAr ? 'إضافة بند جديد' : 'New Item'}
              </button>
            </div>
          )}
        </div>
      )}

      {notice && (
        <p role="status" className="text-xs text-emerald-300 bg-emerald-950/40 border border-emerald-900/70 rounded-md px-4 py-2.5">
          {notice}
        </p>
      )}
      <RequestIdErrorBanner error={error} />

      {/* TAB 1: OPERATIONAL ITEMS CATALOG */}
      {panelTab === 'catalog' && (
        <div className="space-y-4">
          <div className="grid grid-cols-1 md:grid-cols-4 gap-3 bg-[#0F172A] border border-slate-800 rounded-lg p-3.5 text-xs">
            <div className="relative flex items-center gap-1.5">
              <Search className="w-3.5 h-3.5 text-slate-500 absolute start-3 top-2.5 pointer-events-none" />
              <input
                type="text"
                value={searchQ}
                onChange={(e) => setSearchQ(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && void loadAll()}
                placeholder={isAr ? 'بحث بالكود أو الاسم...' : 'Search code or name...'}
                className="w-full ps-8 pe-7 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
              />
              {searchQ && (
                <button
                  type="button"
                  aria-label={isAr ? 'مسح البحث' : 'Clear search'}
                  onClick={() => {
                    setSearchQ('');
                  }}
                  className="absolute end-2 top-2 text-slate-400 hover:text-white"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
            <select
              value={typeFilter}
              onChange={(e) => setTypeFilter(e.target.value)}
              className="px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
            >
              <option value="all">{isAr ? 'جميع الأنواع' : 'All Item Types'}</option>
              {(Object.keys(ITEM_TYPE_LABELS) as OperationalItemType[]).map((k) => (
                <option key={k} value={k}>
                  {isAr ? ITEM_TYPE_LABELS[k].ar : ITEM_TYPE_LABELS[k].en}
                </option>
              ))}
            </select>
            <select
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
              className="px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
            >
              <option value="all">{isAr ? 'جميع الحالات' : 'All Statuses'}</option>
              {(Object.keys(ITEM_STATUS_LABELS) as OperationalItemStatus[]).map((st) => (
                <option key={st} value={st}>
                  {isAr ? ITEM_STATUS_LABELS[st].ar : ITEM_STATUS_LABELS[st].en}
                </option>
              ))}
            </select>
            <label className="flex items-center gap-2 px-2 text-slate-300 cursor-pointer">
              <input
                type="checkbox"
                checked={showDeleted}
                onChange={(e) => setShowDeleted(e.target.checked)}
              />
              <span>{isAr ? 'عرض المحذوفات الناعمة' : 'Include soft-deleted items'}</span>
            </label>
          </div>

          {selectedIds.length > 0 && !readOnly && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-sky-800/60 bg-sky-950/30 px-4 py-2 text-xs text-sky-200">
              <span className="font-medium">
                {isAr ? `تم تحديد ${selectedIds.length} بنداً` : `${selectedIds.length} item(s) selected`}
              </span>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={handleExportSelectedCsv}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded bg-slate-800 hover:bg-slate-700 text-slate-100"
                >
                  <Download className="w-3 h-3" />
                  {isAr ? 'تصدير المحدد CSV' : 'Export Selected CSV'}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setBulkDeleteReason('');
                    setBulkDeleteOpen(true);
                  }}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded bg-red-900/70 hover:bg-red-800 text-red-100"
                >
                  <Trash2 className="w-3 h-3" />
                  {isAr ? 'حذف ناعم للمحدد' : 'Soft-Delete Selected'}
                </button>
                <button
                  type="button"
                  onClick={() => setSelectedIds([])}
                  className="text-sky-300 hover:text-white underline px-1"
                >
                  {isAr ? 'إلغاء التحديد' : 'Clear selection'}
                </button>
              </div>
            </div>
          )}

          <div className="border border-slate-800 rounded-lg bg-[#0F172A] overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-start border-collapse text-xs">
                <thead>
                  <tr className="border-b border-slate-800 bg-slate-900/60 text-slate-400">
                    {!readOnly && (
                      <th className="py-2.5 px-3 w-8">
                        <input
                          type="checkbox"
                          aria-label="Select all items"
                          checked={displayedItems.length > 0 && selectedIds.length === displayedItems.length}
                          onChange={(e) =>
                            setSelectedIds(e.target.checked ? displayedItems.map((i) => i.id) : [])
                          }
                        />
                      </th>
                    )}
                    <th className="py-2.5 px-3 text-start">{isAr ? 'الكود / النوع' : 'Code / Type'}</th>
                    <th className="py-2.5 px-3 text-start">{isAr ? 'الاسم' : 'Name'}</th>
                    <th className="py-2.5 px-3 text-end">{isAr ? 'الكمية' : 'Qty'}</th>
                    <th className="py-2.5 px-3 text-end">{isAr ? 'سعر الوحدة' : 'Unit Price'}</th>
                    <th className="py-2.5 px-3 text-end">
                      {isAr ? `الإجمالي (${displayCurrency})` : `Total (${displayCurrency})`}
                    </th>
                    <th className="py-2.5 px-3 text-start">{isAr ? 'الحالة / الإصدار' : 'Status / Ver'}</th>
                    <th className="py-2.5 px-3 text-start">{isAr ? 'إجراءات' : 'Actions'}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/70">
                  {displayedItems.map((it) => {
                    const isDeleted = Boolean(it.deleted_at);
                    return (
                      <tr key={it.id} className={isDeleted ? 'opacity-60 bg-red-950/15' : ''}>
                        {!readOnly && (
                          <td className="py-2.5 px-3">
                            <input
                              type="checkbox"
                              checked={selectedIds.includes(it.id)}
                              onChange={(e) =>
                                setSelectedIds((prev) =>
                                  e.target.checked ? [...prev, it.id] : prev.filter((id) => id !== it.id),
                                )
                              }
                            />
                          </td>
                        )}
                        <td className="py-2.5 px-3">
                          <div dir="ltr" className="font-mono font-semibold text-slate-100 text-start">{it.code}</div>
                          <div className="text-[11px] text-slate-400">
                            {isAr ? ITEM_TYPE_LABELS[it.item_type]?.ar : ITEM_TYPE_LABELS[it.item_type]?.en}
                          </div>
                        </td>
                        <td className="py-2.5 px-3">
                          <div className="font-medium text-slate-100">{isAr && it.name_ar ? it.name_ar : it.name}</div>
                          {it.accounting_period && (
                            <div dir="ltr" className="text-[10px] font-mono text-slate-500 text-start">
                              Period: {it.accounting_period}
                            </div>
                          )}
                          {isDeleted && it.delete_reason && (
                            <div className="text-[10px] text-red-300">Deleted: {it.delete_reason}</div>
                          )}
                        </td>
                        <td dir="ltr" className="py-2.5 px-3 text-end font-mono tabular-nums text-slate-200">
                          {it.qty.toLocaleString('en-US')} <span className="text-slate-400">{it.unit}</span>
                        </td>
                        <td dir="ltr" className="py-2.5 px-3 text-end font-mono tabular-nums text-slate-200">
                          {formatCurrencyAmount(it.unit_price, it.currency, { decimals: it.currency === 'YER' ? 0 : 4 })}
                        </td>
                        <td dir="ltr" className="py-2.5 px-3 text-end font-mono tabular-nums">
                          <div className="font-semibold text-slate-100">
                            {formatInDisplayCurrency(it.amount_usd_equivalent)}
                          </div>
                          <div className="text-[10px] text-slate-400">
                            Snap: ${it.amount_usd_equivalent.toFixed(2)} ({it.currency}/{it.fx_regime})
                          </div>
                        </td>
                        <td className="py-2.5 px-3">
                          <span
                            className={`inline-block px-2 py-0.5 rounded-full text-[10px] font-mono uppercase ${
                              isDeleted
                                ? 'bg-red-950/70 text-red-300 border border-red-800/70'
                                : it.status === 'settled' || it.status === 'invoiced'
                                  ? 'bg-amber-950/70 text-amber-300 border border-amber-800/70'
                                  : 'bg-emerald-950/70 text-emerald-300 border border-emerald-800/70'
                            }`}
                          >
                            {isDeleted ? 'deleted' : it.status}
                          </span>
                          <span dir="ltr" className="ms-1.5 font-mono text-[10px] text-slate-400">
                            v{it.version}
                          </span>
                        </td>
                        <td className="py-2.5 px-3">
                          <div className="flex flex-wrap gap-1">
                            {!readOnly && !isDeleted && (
                              <>
                                <button
                                  type="button"
                                  onClick={() => openEditModal(it)}
                                  className="inline-flex items-center gap-1 px-2 py-1 rounded bg-slate-800 hover:bg-slate-700 text-slate-200"
                                  title="Edit minor metadata"
                                >
                                  <Edit3 className="w-3 h-3" /> {isAr ? 'تعديل' : 'Edit'}
                                </button>
                                <button
                                  type="button"
                                  onClick={() => openAmendDrawer(it)}
                                  className="inline-flex items-center gap-1 px-2 py-1 rounded bg-amber-900/50 hover:bg-amber-800/60 text-amber-200 border border-amber-700/50"
                                  title="Formal amendment with audit diff"
                                >
                                  <FileDiff className="w-3 h-3" /> {isAr ? 'تصحيح رسمي' : 'Amend'}
                                </button>
                                <button
                                  type="button"
                                  onClick={() => {
                                    setDeleteTarget(it);
                                    setDeleteReason('');
                                  }}
                                  className="inline-flex items-center gap-1 px-2 py-1 rounded bg-red-950/60 hover:bg-red-900/70 text-red-300 border border-red-800/50"
                                  title="Soft-delete item"
                                >
                                  <Trash2 className="w-3 h-3" />
                                </button>
                              </>
                            )}
                            {!readOnly && isDeleted && (
                              <button
                                type="button"
                                onClick={() => void handleRestore(it)}
                                className="inline-flex items-center gap-1 px-2 py-1 rounded bg-emerald-900/60 hover:bg-emerald-800 text-emerald-200"
                              >
                                <ArchiveRestore className="w-3 h-3" /> {isAr ? 'استعادة' : 'Restore'}
                              </button>
                            )}
                            {!readOnly && (
                              <button
                                type="button"
                                onClick={() => void openHistory(it)}
                                className="inline-flex items-center gap-1 px-2 py-1 rounded bg-slate-800 hover:bg-slate-700 text-sky-300"
                                title="Audit & Amendment History"
                              >
                                <History className="w-3 h-3" />
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                  {displayedItems.length === 0 && (
                    <tr>
                      <td colSpan={readOnly ? 7 : 8} className="py-10 text-center text-slate-500">
                        {isAr
                          ? 'لا توجد بنود تشغيلية مسجلة حالياً. انقر على "إضافة بند جديد" أو "استيراد مع معاينة".'
                          : 'No operational items found. Click "New Item" or "Import (Dry-Run)" to populate the catalog.'}
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* TAB 2: MAKER-CHECKER DUAL-APPROVAL QUEUE */}
      {panelTab === 'approvals' && !readOnly && (
        <div className="space-y-3">
          <div className="text-xs text-slate-400">
            {isAr ? (
              <>
                التصحيحات التي تتجاوز عتبة الموافقة المزدوجة (<span dir="ltr" className="font-mono text-slate-200">${dualThreshold.toFixed(2)} USD</span>) تنتظر هنا موافقة مراجع ثانٍ.
              </>
            ) : (
              <>
                Amendments exceeding the dual-approval threshold (<span dir="ltr" className="font-mono text-slate-200">${dualThreshold.toFixed(2)} USD</span>) wait here for a second approver.
              </>
            )}
          </div>
          {pendingAmendments.length === 0 ? (
            <div className="rounded-lg border border-slate-800 bg-[#0F172A] p-8 text-center text-xs text-slate-400">
              {isAr ? 'لا توجد تصحيحات عالية القيمة بانتظار الموافقة الثانية.' : 'No pending high-value amendments awaiting second approval.'}
            </div>
          ) : (
            pendingAmendments.map((am) => (
              <div key={am.id} className="rounded-lg border border-amber-800/60 bg-[#0F172A] p-4 space-y-3 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <span className="font-semibold text-amber-200">
                      {isAr ? `تصحيح #${am.id.slice(0, 8)}` : `Amendment #${am.id.slice(0, 8)}`}
                    </span>
                    <span className="ms-2 text-slate-400">
                      {isAr ? 'بواسطة' : 'by'} {am.actor_email} · {am.created_at.slice(0, 19)}
                    </span>
                  </div>
                  <span dir="ltr" className="font-mono font-semibold text-amber-300">
                    {isAr ? 'الفارق:' : 'Delta:'} {am.delta_usd_equivalent >= 0 ? '+' : ''}${am.delta_usd_equivalent.toFixed(2)} USD
                  </span>
                </div>
                <p className="text-slate-300">
                  {isAr ? 'السبب:' : 'Reason:'} {am.reason}
                </p>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 bg-[#0B1120] rounded p-2.5 font-mono text-[11px]">
                  {Object.entries(am.diff || {}).map(([field, change]) => (
                    <div key={field} className="flex justify-between gap-2">
                      <span className="text-slate-400">{field}:</span>
                      <span dir="ltr" className="text-slate-200">
                        {String(change.before)} → <strong className="text-emerald-300">{String(change.after)}</strong>
                      </span>
                    </div>
                  ))}
                </div>
                <div className="flex flex-wrap gap-2">
                  <ActionButton
                    type="button"
                    loading={isLocked(`dc-approve:${am.id}`)}
                    onClick={() => void handleDecideAmendment(am.id, 'approve')}
                    className="inline-flex items-center gap-1 px-3 py-1.5 rounded bg-emerald-700 hover:bg-emerald-600 text-white"
                  >
                    <CheckCircle2 className="w-3.5 h-3.5" /> {isAr ? 'اعتماد (المراجع الثاني)' : 'Approve (Second Checker)'}
                  </ActionButton>
                  <ActionButton
                    type="button"
                    loading={isLocked(`dc-approve:${am.id}`)}
                    onClick={() => void handleDecideAmendment(am.id, 'reject')}
                    className="inline-flex items-center gap-1 px-3 py-1.5 rounded bg-red-800 hover:bg-red-700 text-white"
                  >
                    <XCircle className="w-3.5 h-3.5" /> {isAr ? 'رفض' : 'Reject'}
                  </ActionButton>
                </div>
              </div>
            ))
          )}
        </div>
      )}

      {/* TAB 3: WAYBILL-TO-INVOICE RECONCILIATION */}
      {panelTab === 'reconciliation' && !readOnly && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-slate-800 bg-[#0F172A] p-4 text-xs">
            <div>
              <div className="font-semibold text-slate-100">
                {isAr ? 'مطابقة كميات الإرساليات مقابل الفواتير' : 'Waybill-to-Invoice Quantity Reconciliation'}
              </div>
              <div className="text-slate-400 mt-0.5">
                {isAr ? (
                  <>
                    يكشف فروقات الكميات بين المرسل والمستلم/الموقع والمفوتر التي تتجاوز حد السماح (
                    <span dir="ltr" className="font-mono text-slate-200">
                      ±{reconciliation?.tolerance_pct ?? 2}% / ±{reconciliation?.tolerance_m3 ?? 0.5} m³
                    </span>
                    ).
                  </>
                ) : (
                  <>
                    Flags mismatches between Dispatched Qty, Delivered/Signed Qty, and Billed Qty exceeding tolerance (
                    <span dir="ltr" className="font-mono text-slate-200">
                      ±{reconciliation?.tolerance_pct ?? 2}% / ±{reconciliation?.tolerance_m3 ?? 0.5} m³
                    </span>
                    ).
                  </>
                )}
              </div>
            </div>
            <span
              className={`px-2.5 py-1 rounded-full font-mono text-[11px] ${
                (reconciliation?.mismatch_count ?? 0) > 0
                  ? 'bg-red-950/70 text-red-300 border border-red-800'
                  : 'bg-emerald-950/70 text-emerald-300 border border-emerald-800'
              }`}
            >
              {isAr
                ? `${reconciliation?.mismatch_count ?? 0} فروقات مرصودة`
                : `${reconciliation?.mismatch_count ?? 0} Mismatch(es) Flagged`}
            </span>
          </div>

          <div className="border border-slate-800 rounded-lg bg-[#0F172A] overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-start border-collapse text-xs">
                <thead>
                  <tr className="border-b border-slate-800 bg-slate-900/60 text-slate-400">
                    <th className="py-2.5 px-3 text-start">{isAr ? 'المرفق الصحي' : 'Facility'}</th>
                    <th className="py-2.5 px-3 text-end">{isAr ? 'المرسل (م³)' : 'Dispatched (m³)'}</th>
                    <th className="py-2.5 px-3 text-end">{isAr ? 'المستلم / الموقع (م³)' : 'Delivered/Signed (m³)'}</th>
                    <th className="py-2.5 px-3 text-end">{isAr ? 'المفوتر للعميل (م³)' : 'Billed Client (m³)'}</th>
                    <th className="py-2.5 px-3 text-end">{isAr ? 'الفرق (المستلم مقابل المفوتر)' : 'Variance (Deliv vs Billed)'}</th>
                    <th className="py-2.5 px-3 text-start">{isAr ? 'الحالة' : 'Status'}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/70">
                  {(reconciliation?.rows || []).map((r) => (
                    <tr key={r.facility_id} className={r.status === 'mismatch' ? 'bg-red-950/15' : ''}>
                      <td className="py-2.5 px-3 font-medium text-slate-100">{r.facility_name}</td>
                      <td dir="ltr" className="py-2.5 px-3 text-end font-mono tabular-nums text-slate-300">{r.dispatched_m3.toFixed(2)}</td>
                      <td dir="ltr" className="py-2.5 px-3 text-end font-mono tabular-nums text-slate-200">{r.delivered_signed_m3.toFixed(2)}</td>
                      <td dir="ltr" className="py-2.5 px-3 text-end font-mono tabular-nums text-slate-200">{r.billed_client_m3.toFixed(2)}</td>
                      <td dir="ltr" className={`py-2.5 px-3 text-end font-mono tabular-nums ${r.status === 'mismatch' ? 'text-red-300 font-semibold' : 'text-emerald-300'}`}>
                        {r.variance_delivered_vs_billed_m3 >= 0 ? '+' : ''}{r.variance_delivered_vs_billed_m3.toFixed(2)} m³ ({r.variance_delivered_vs_billed_pct}%)
                      </td>
                      <td className="py-2.5 px-3">
                        <span className={`px-2 py-0.5 rounded-full text-[10px] font-mono uppercase ${r.status === 'mismatch' ? 'bg-red-950/70 text-red-300 border border-red-800' : 'bg-emerald-950/70 text-emerald-300 border border-emerald-800'}`}>
                          {r.status}
                        </span>
                      </td>
                    </tr>
                  ))}
                  {(!reconciliation || reconciliation.rows.length === 0) && (
                    <tr>
                      <td colSpan={6} className="py-8 text-center text-slate-500">
                        {isAr ? 'لا توجد كميات مرسلة أو مفوترة للمطابقة حتى الآن.' : 'No dispatched/billed quantities found for reconciliation yet.'}
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* TAB 4: ACCOUNTING PERIOD LOCKS & GUARDRAIL SETTINGS */}
      {panelTab === 'governance' && !readOnly && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          <form onSubmit={handleSaveGovernanceSettings} className="border border-slate-800 rounded-lg bg-[#0F172A] p-5 space-y-4 text-xs">
            <h3 className="text-sm font-semibold text-slate-100">
              {isAr ? 'حدود الموافقة المزدوجة ومطابقة الكميات' : 'Maker-Checker & Reconciliation Thresholds'}
            </h3>
            <div className="grid grid-cols-2 gap-3">
              <label className="space-y-1">
                <span className="text-slate-400">{isAr ? 'نسبة سماح المطابقة (%)' : 'Reconciliation Tolerance (%)'}</span>
                <input type="number" dir="ltr" step="0.1" min="0" value={tolPctInput} onChange={(e) => setTolPctInput(e.target.value)} className="w-full px-3 py-2 font-mono tabular-nums bg-[#0B1120] border border-slate-700 rounded text-slate-100" />
              </label>
              <label className="space-y-1">
                <span className="text-slate-400">{isAr ? 'سماح المطابقة (م³)' : 'Reconciliation Tolerance (m³)'}</span>
                <input type="number" dir="ltr" step="0.1" min="0" value={tolM3Input} onChange={(e) => setTolM3Input(e.target.value)} className="w-full px-3 py-2 font-mono tabular-nums bg-[#0B1120] border border-slate-700 rounded text-slate-100" />
              </label>
            </div>
            <label className="block space-y-1">
              <span className="text-slate-400">{isAr ? 'عتبة الموافقة المزدوجة (مكافئ USD)' : 'Dual-Approval Threshold (USD Equivalent)'}</span>
              <input type="number" dir="ltr" step="100" min="0" value={dualThreshInput} onChange={(e) => setDualThreshInput(e.target.value)} className="w-full px-3 py-2 font-mono tabular-nums bg-[#0B1120] border border-slate-700 rounded text-slate-100" />
            </label>
            <ActionButton
              type="submit"
              loading={isLocked('dc-save-settings')}
              className="px-4 py-2 text-xs font-medium text-white rounded-md"
              style={{ backgroundColor: 'var(--brand-primary)' }}
            >
              {isAr ? 'حفظ ضوابط النظام' : 'Save ERP Guardrails'}
            </ActionButton>
          </form>

          <div className="border border-slate-800 rounded-lg bg-[#0F172A] p-5 space-y-4 text-xs">
            <h3 className="text-sm font-semibold text-slate-100 flex items-center gap-2">
              <Lock className="w-4 h-4 text-amber-400" />
              {isAr ? 'إغلاق الفترات المحاسبية' : 'Accounting Period Lock'}
            </h3>
            <p className="text-slate-400">
              {isAr
                ? 'إغلاق الشهر يمنع أي تعديل أو تصحيح أو حذف ناعم أو فوترة داخل ذلك الشهر. فقط المشرف العام للمنصة يمكنه إعادة فتحه بسجل تدقيقي.'
                : 'Closed months block all item edits, amendments, soft-deletes, deliveries, and invoicing. Only Platform Super Admin can reopen a closed month with an audit entry.'}
            </p>
            <form onSubmit={handleClosePeriod} className="flex flex-wrap gap-2">
              <input
                type="month"
                dir="ltr"
                value={closePeriodInput}
                onChange={(e) => setClosePeriodInput(e.target.value)}
                className="px-3 py-2 font-mono bg-[#0B1120] border border-slate-700 rounded text-slate-100"
              />
              <input
                type="text"
                required
                minLength={3}
                value={closePeriodReason}
                onChange={(e) => setClosePeriodReason(e.target.value)}
                placeholder={isAr ? 'سبب الإغلاق...' : 'Close reason...'}
                className="flex-1 min-w-[160px] px-3 py-2 bg-[#0B1120] border border-slate-700 rounded text-slate-100"
              />
              <ActionButton
                type="submit"
                loading={isLocked('dc-close-period')}
                className="px-3.5 py-2 rounded bg-amber-700 hover:bg-amber-600 text-white font-medium"
              >
                {isAr ? 'إغلاق الفترة' : 'Close Period'}
              </ActionButton>
            </form>
            <div className="space-y-1.5 pt-2 border-t border-slate-800">
              {periods.map((p) => (
                <div key={p.period_yyyy_mm} className="flex items-center justify-between rounded bg-[#0B1120] px-3 py-2">
                  <div>
                    <span dir="ltr" className="font-mono font-semibold text-slate-100">{p.period_yyyy_mm}</span>
                    <span className="ms-2 text-slate-400">{p.close_reason || p.reopen_reason || ''}</span>
                  </div>
                  <span className={`px-2 py-0.5 rounded-full text-[10px] font-mono uppercase ${p.status === 'closed' ? 'bg-red-950/70 text-red-300 border border-red-800' : 'bg-emerald-950/70 text-emerald-300 border border-emerald-800'}`}>
                    {p.status}
                  </span>
                </div>
              ))}
              {periods.length === 0 && (
                <div className="text-slate-500">
                  {isAr ? 'لا توجد فترات مغلقة حالياً.' : 'No periods closed yet.'}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* CREATE ITEM MODAL */}
      {showCreate && (
        <div role="dialog" aria-modal="true" className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4 overflow-y-auto">
          <form onSubmit={handleCreateItem} className="w-full max-w-lg rounded-lg border border-slate-700 bg-[#0F172A] p-6 space-y-4 text-xs my-auto">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-semibold text-slate-50">{isAr ? 'إضافة بند تشغيلي جديد' : 'Create Operational Item'}</h3>
              <button type="button" aria-label={isAr ? 'إغلاق' : 'Close'} onClick={() => setShowCreate(false)} className="text-slate-400 hover:text-white"><X className="w-4 h-4" /></button>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <label className="space-y-1">
                <span className="text-slate-400">{isAr ? 'نوع البند' : 'Item Type'}</span>
                <select value={cType} onChange={(e) => setCType(e.target.value as OperationalItemType)} className="w-full px-2.5 py-2 bg-[#0B1120] border border-slate-700 rounded text-slate-100">
                  {(Object.keys(ITEM_TYPE_LABELS) as OperationalItemType[]).map((k) => (
                    <option key={k} value={k}>{isAr ? ITEM_TYPE_LABELS[k].ar : ITEM_TYPE_LABELS[k].en}</option>
                  ))}
                </select>
              </label>
              <label className="space-y-1">
                <span className="text-slate-400">{isAr ? 'الكود *' : 'Code *'}</span>
                <input type="text" dir="ltr" required minLength={2} value={cCode} onChange={(e) => setCCode(e.target.value)} placeholder="e.g. LTA-SAN-01" className="w-full px-2.5 py-2 font-mono bg-[#0B1120] border border-slate-700 rounded text-slate-100" />
              </label>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <label className="space-y-1">
                <span className="text-slate-400">{isAr ? 'الاسم (EN) *' : 'Name (EN) *'}</span>
                <input type="text" required minLength={2} value={cName} onChange={(e) => setCName(e.target.value)} placeholder={isAr ? 'اسم البند بالإنجليزية' : 'Item name in English'} className="w-full px-2.5 py-2 bg-[#0B1120] border border-slate-700 rounded text-slate-100" />
              </label>
              <label className="space-y-1">
                <span className="text-slate-400">{isAr ? 'الاسم (AR)' : 'Name (AR)'}</span>
                <input type="text" dir="rtl" value={cNameAr} onChange={(e) => setCNameAr(e.target.value)} placeholder={isAr ? 'اسم البند بالعربية' : 'Arabic display name'} className="w-full px-2.5 py-2 bg-[#0B1120] border border-slate-700 rounded text-slate-100" />
              </label>
            </div>
            <div className="grid grid-cols-3 gap-3">
              <label className="space-y-1">
                <span className="text-slate-400">{isAr ? 'الوحدة' : 'Unit'}</span>
                <select value={cUnit} onChange={(e) => setCUnit(e.target.value)} className="w-full px-2.5 py-2 bg-[#0B1120] border border-slate-700 rounded text-slate-100">
                  {CANONICAL_UNITS.map((u) => (
                    <option key={u.value} value={u.value}>{isAr ? u.ar : u.en}</option>
                  ))}
                  {!CANONICAL_UNITS.some((u) => u.value === cUnit) && cUnit && (
                    <option value={cUnit}>{cUnit}</option>
                  )}
                </select>
              </label>
              <label className="space-y-1">
                <span className="text-slate-400">{isAr ? 'الكمية' : 'Qty'}</span>
                <input type="number" dir="ltr" required step="0.001" min="0" value={cQty} onChange={(e) => setCQty(e.target.value)} className="w-full px-2.5 py-2 font-mono tabular-nums bg-[#0B1120] border border-slate-700 rounded text-slate-100" />
              </label>
              <label className="space-y-1">
                <span className="text-slate-400">{isAr ? 'سعر الوحدة' : 'Unit Price'}</span>
                <input type="number" dir="ltr" required step="0.0001" min="0" value={cUnitPrice} onChange={(e) => setCUnitPrice(e.target.value)} className="w-full px-2.5 py-2 font-mono tabular-nums bg-[#0B1120] border border-slate-700 rounded text-slate-100" />
              </label>
            </div>
            <div className="grid grid-cols-3 gap-3">
              <label className="space-y-1">
                <span className="text-slate-400">{isAr ? 'العملة' : 'Currency'}</span>
                <select value={cCurrency} onChange={(e) => handleCreateCurrencyChange(e.target.value as CurrencyCode)} className="w-full px-2.5 py-2 font-mono bg-[#0B1120] border border-slate-700 rounded text-slate-100">
                  <option value="USD">USD</option>
                  <option value="YER">YER</option>
                  <option value="SAR">SAR</option>
                </select>
              </label>
              <label className="space-y-1">
                <span className="text-slate-400">{isAr ? 'نظام الصرف' : 'FX Regime'}</span>
                <select
                  value={cCurrency === 'YER' ? (cRegime === 'ADEN' ? 'ADEN' : 'SANAA') : 'STANDARD'}
                  disabled={cCurrency !== 'YER'}
                  onChange={(e) => setCRegime(e.target.value as FxRegime)}
                  className="w-full px-2.5 py-2 font-mono bg-[#0B1120] border border-slate-700 rounded text-slate-100 disabled:opacity-60"
                >
                  {cCurrency === 'YER' ? (
                    <>
                      <option value="SANAA">SANAA ({resolveFxRate('YER', 'SANAA', fxRateMap)}/$)</option>
                      <option value="ADEN">ADEN ({resolveFxRate('YER', 'ADEN', fxRateMap)}/$)</option>
                    </>
                  ) : (
                    <option value="STANDARD">STANDARD</option>
                  )}
                </select>
              </label>
              <label className="space-y-1">
                <span className="text-slate-400">{isAr ? 'الفترة (YYYY-MM)' : 'Period (YYYY-MM)'}</span>
                <input type="month" dir="ltr" value={cPeriod} onChange={(e) => setCPeriod(e.target.value)} className="w-full px-2.5 py-2 font-mono bg-[#0B1120] border border-slate-700 rounded text-slate-100" />
              </label>
            </div>
            <div className="rounded bg-[#0B1120] border border-slate-800 px-3 py-2 flex items-center justify-between gap-2 text-sky-300">
              <span>{isAr ? 'المكافئ المثبت بالدولار (لقطة الصرف):' : 'Snapshot USD Equivalent:'}</span>
              <span dir="ltr" className="font-mono tabular-nums font-semibold">
                $
                {convertCurrencyToUsd(
                  (Number(cQty) || 0) * (Number(cUnitPrice) || 0),
                  cCurrency,
                  cCurrency === 'YER' ? (cRegime === 'ADEN' ? 'ADEN' : 'SANAA') : 'STANDARD',
                  fxRateMap,
                ).toFixed(2)}{' '}
                USD
              </span>
            </div>
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setShowCreate(false)} className="px-3.5 py-2 rounded bg-slate-800 hover:bg-slate-700 text-slate-300">
                {isAr ? 'إلغاء' : 'Cancel'}
              </button>
              <ActionButton type="submit" loading={isLocked('dc-create')} className="px-4 py-2 rounded text-white" style={{ backgroundColor: 'var(--brand-primary)' }}>
                {isAr ? 'إنشاء البند' : 'Create Item'}
              </ActionButton>
            </div>
          </form>
        </div>
      )}

      {/* QUICK EDIT METADATA MODAL */}
      {editTarget && (
        <div role="dialog" aria-modal="true" className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4">
          <form onSubmit={handleSaveEdit} className="w-full max-w-md rounded-lg border border-slate-700 bg-[#0F172A] p-6 space-y-4 text-xs">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-semibold text-slate-50">
                {isAr ? `تعديل البيانات الوصفية · ${editTarget.code} (v${editTarget.version})` : `Edit Metadata · ${editTarget.code} (v${editTarget.version})`}
              </h3>
              <button type="button" aria-label={isAr ? 'إغلاق' : 'Close'} onClick={() => setEditTarget(null)} className="text-slate-400 hover:text-white"><X className="w-4 h-4" /></button>
            </div>
            <p className="text-[11px] text-slate-400">
              {isAr ? 'التعديلات البسيطة للأسماء تحفظ مباشرة. لتعديل الكمية أو السعر أو العملة استخدم ' : 'Minor typo/label fixes save directly. To modify Qty, Unit Price, or Currency, use '}
              <button
                type="button"
                onClick={() => {
                  const target = editTarget;
                  setEditTarget(null);
                  openAmendDrawer(target);
                }}
                className="text-amber-300 underline"
              >
                {isAr ? 'التصحيح الرسمي' : 'Formal Amend'}
              </button>
              .
            </p>
            <label className="block space-y-1">
              <span className="text-slate-400">{isAr ? 'الاسم (EN) *' : 'Name (EN) *'}</span>
              <input type="text" required value={eName} onChange={(e) => setEName(e.target.value)} className="w-full px-3 py-2 bg-[#0B1120] border border-slate-700 rounded text-slate-100" />
            </label>
            <label className="block space-y-1">
              <span className="text-slate-400">{isAr ? 'الاسم (AR)' : 'Name (AR)'}</span>
              <input type="text" dir="rtl" value={eNameAr} onChange={(e) => setENameAr(e.target.value)} className="w-full px-3 py-2 bg-[#0B1120] border border-slate-700 rounded text-slate-100" />
            </label>
            <div className="grid grid-cols-2 gap-3">
              <label className="space-y-1">
                <span className="text-slate-400">{isAr ? 'الوحدة' : 'Unit'}</span>
                <select value={eUnit} onChange={(e) => setEUnit(e.target.value)} className="w-full px-3 py-2 bg-[#0B1120] border border-slate-700 rounded text-slate-100">
                  {CANONICAL_UNITS.map((u) => (
                    <option key={u.value} value={u.value}>{isAr ? u.ar : u.en}</option>
                  ))}
                  {!CANONICAL_UNITS.some((u) => u.value === eUnit) && eUnit && (
                    <option value={eUnit}>{eUnit}</option>
                  )}
                </select>
              </label>
              <label className="space-y-1">
                <span className="text-slate-400">{isAr ? 'الوصف' : 'Description'}</span>
                <input type="text" value={eDesc} onChange={(e) => setEDesc(e.target.value)} className="w-full px-3 py-2 bg-[#0B1120] border border-slate-700 rounded text-slate-100" />
              </label>
            </div>
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setEditTarget(null)} className="px-3.5 py-2 rounded bg-slate-800 hover:bg-slate-700 text-slate-300">
                {isAr ? 'إلغاء' : 'Cancel'}
              </button>
              <ActionButton type="submit" loading={isLocked(`dc-edit:${editTarget.id}`)} className="px-4 py-2 rounded text-white" style={{ backgroundColor: 'var(--brand-primary)' }}>
                {isAr ? 'حفظ البيانات' : 'Save Metadata'}
              </ActionButton>
            </div>
          </form>
        </div>
      )}

      {/* FORMAL AMEND DRAWER WITH BEFORE/AFTER DIFF */}
      {amendTarget && (
        <div role="dialog" aria-modal="true" className="fixed inset-0 z-50 bg-black/75 flex justify-end">
          <form onSubmit={handleSubmitAmend} className="w-full max-w-lg h-full overflow-y-auto bg-[#0F172A] border-s border-slate-700 p-6 space-y-4 text-xs">
            <div className="flex items-center justify-between border-b border-slate-800 pb-3">
              <div>
                <h3 className="text-base font-semibold text-amber-200 flex items-center gap-2">
                  <FileDiff className="w-4 h-4" />
                  {isAr ? `تصحيح رسمي · ${amendTarget.code}` : `Formal Amendment · ${amendTarget.code}`}
                </h3>
                <p className="text-[11px] text-slate-400">
                  {isAr
                    ? `ينشئ سجل تدقيق غير قابل للتغيير مع الفروقات ولقطة الصرف (v${amendTarget.version} ← v${amendTarget.version + 1}).`
                    : `Creates an immutable audit record with before/after diff & FX snapshot (v${amendTarget.version} → v${amendTarget.version + 1}).`}
                </p>
              </div>
              <button type="button" aria-label={isAr ? 'إغلاق' : 'Close'} onClick={() => setAmendTarget(null)} className="text-slate-400 hover:text-white"><X className="w-4 h-4" /></button>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <label className="space-y-1 col-span-2">
                <span className="text-slate-400">{isAr ? 'اسم البند' : 'Item Name'}</span>
                <input type="text" required value={aName} onChange={(e) => setAName(e.target.value)} className="w-full px-3 py-2 bg-[#0B1120] border border-slate-700 rounded text-slate-100" />
              </label>
              <label className="space-y-1">
                <span className="text-slate-400">{isAr ? `الكمية الجديدة (${amendTarget.unit})` : `New Quantity (${amendTarget.unit})`}</span>
                <input type="number" dir="ltr" required step="0.001" min="0" value={aQty} onChange={(e) => setAQty(e.target.value)} className="w-full px-3 py-2 font-mono tabular-nums bg-[#0B1120] border border-slate-700 rounded text-slate-100" />
              </label>
              <label className="space-y-1">
                <span className="text-slate-400">{isAr ? 'سعر الوحدة الجديد' : 'New Unit Price'}</span>
                <input type="number" dir="ltr" required step="0.0001" min="0" value={aUnitPrice} onChange={(e) => setAUnitPrice(e.target.value)} className="w-full px-3 py-2 font-mono tabular-nums bg-[#0B1120] border border-slate-700 rounded text-slate-100" />
              </label>
              <label className="space-y-1">
                <span className="text-slate-400">{isAr ? 'العملة' : 'Currency'}</span>
                <select value={aCurrency} onChange={(e) => handleAmendCurrencyChange(e.target.value as CurrencyCode)} className="w-full px-3 py-2 font-mono bg-[#0B1120] border border-slate-700 rounded text-slate-100">
                  <option value="USD">USD</option>
                  <option value="YER">YER</option>
                  <option value="SAR">SAR</option>
                </select>
              </label>
              <label className="space-y-1">
                <span className="text-slate-400">{isAr ? 'نظام الصرف' : 'FX Regime'}</span>
                <select
                  value={aCurrency === 'YER' ? (aRegime === 'ADEN' ? 'ADEN' : 'SANAA') : 'STANDARD'}
                  disabled={aCurrency !== 'YER'}
                  onChange={(e) => setARegime(e.target.value as FxRegime)}
                  className="w-full px-3 py-2 font-mono bg-[#0B1120] border border-slate-700 rounded text-slate-100 disabled:opacity-60"
                >
                  {aCurrency === 'YER' ? (
                    <>
                      <option value="SANAA">SANAA ({resolveFxRate('YER', 'SANAA', fxRateMap)}/$)</option>
                      <option value="ADEN">ADEN ({resolveFxRate('YER', 'ADEN', fxRateMap)}/$)</option>
                    </>
                  ) : (
                    <option value="STANDARD">STANDARD</option>
                  )}
                </select>
              </label>
            </div>

            {/* Live Before / After Diff Preview */}
            <div className="rounded-md border border-slate-800 bg-[#0B1120] p-3 space-y-2">
              <div className="text-[11px] font-semibold text-slate-300">
                {isAr ? 'معاينة الفروقات (قبل / بعد)' : 'Live Before / After Diff Preview'}
              </div>
              <div className="grid grid-cols-3 gap-2 font-mono text-[11px]">
                <span className="text-slate-500">{isAr ? 'الحقل' : 'Field'}</span>
                <span className="text-slate-500">{isAr ? 'قبل' : 'Before'}</span>
                <span className="text-slate-500">{isAr ? 'بعد' : 'After'}</span>
                <span className="text-slate-400">{isAr ? 'الكمية' : 'Qty'}</span>
                <span dir="ltr" className="text-slate-300 tabular-nums">{amendTarget.qty}</span>
                <span dir="ltr" className="text-amber-300 tabular-nums">{aQty}</span>
                <span className="text-slate-400">{isAr ? 'السعر' : 'Unit Price'}</span>
                <span dir="ltr" className="text-slate-300 tabular-nums">{amendTarget.unit_price} {amendTarget.currency}</span>
                <span dir="ltr" className="text-amber-300 tabular-nums">{aUnitPrice} {aCurrency}</span>
                <span className="text-slate-400">{isAr ? 'فارق USD' : 'USD Delta'}</span>
                <span dir="ltr" className="text-slate-300 tabular-nums">${amendTarget.amount_usd_equivalent.toFixed(2)}</span>
                <span dir="ltr" className={`font-semibold tabular-nums ${amendPreviewDeltaUsd >= 0 ? 'text-emerald-300' : 'text-red-300'}`}>
                  {amendPreviewDeltaUsd >= 0 ? '+' : ''}${amendPreviewDeltaUsd.toFixed(2)}
                </span>
              </div>
            </div>

            {amendExceedsDualThreshold && (
              <div className="rounded-md border border-amber-700/70 bg-amber-950/40 p-3 space-y-2 text-amber-200">
                <div className="flex items-center gap-1.5 font-semibold">
                  <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0" />
                  {isAr
                    ? `تم تجاوز عتبة الموافقة المزدوجة ($${dualThreshold.toFixed(2)}+)`
                    : `High-Value Dual-Approval Threshold Triggered ($${dualThreshold.toFixed(2)}+)`}
                </div>
                <p className="text-[11px]">
                  {isAr
                    ? 'الإرسال بدون سبب تجاوز إشرافي سيضع التصحيح في طابور الموافقة الثانية.'
                    : 'Submitting without a supervisor override reason will queue this amendment for a second approver.'}
                </p>
                <input
                  type="text"
                  value={aSupervisorOverride}
                  onChange={(e) => setASupervisorOverride(e.target.value)}
                  placeholder={isAr ? 'اختياري: سبب التجاوز الإشرافي للتنفيذ الفوري' : 'Optional: Supervisor override reason to apply immediately'}
                  className="w-full px-2.5 py-1.5 bg-[#0B1120] border border-amber-700/60 rounded text-slate-100"
                />
              </div>
            )}

            <label className="block space-y-1">
              <span className="text-slate-300 font-medium">{isAr ? 'سبب التصحيح الإلزامي *' : 'Mandatory Amendment Reason *'}</span>
              <textarea
                rows={3}
                required
                minLength={3}
                value={aReason}
                onChange={(e) => setAReason(e.target.value)}
                placeholder={isAr ? 'اشرح سبب تعديل الكمية أو السعر أو العملة...' : 'Explain why qty, rate, or currency is being amended...'}
                className="w-full px-3 py-2 bg-[#0B1120] border border-slate-700 rounded text-slate-100"
              />
            </label>

            <div className="flex justify-end gap-2 pt-2">
              <button type="button" onClick={() => setAmendTarget(null)} className="px-3.5 py-2 rounded bg-slate-800 hover:bg-slate-700 text-slate-300">
                {isAr ? 'إلغاء' : 'Cancel'}
              </button>
              <ActionButton type="submit" loading={isLocked(`dc-amend:${amendTarget.id}`)} className="px-4 py-2 rounded bg-amber-600 hover:bg-amber-500 text-white font-medium">
                {amendExceedsDualThreshold && !aSupervisorOverride.trim()
                  ? isAr ? 'إرسال للموافقة المزدوجة' : 'Submit for Dual Approval'
                  : isAr ? 'تسجيل التصحيح الرسمي' : 'Record Formal Amendment'}
              </ActionButton>
            </div>
          </form>
        </div>
      )}

      {/* SOFT DELETE CONFIRMATION MODAL */}
      {deleteTarget && (
        <div role="dialog" aria-modal="true" className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4">
          <form onSubmit={handleSoftDelete} className="w-full max-w-md rounded-lg border border-red-900/70 bg-[#0F172A] p-6 space-y-4 text-xs">
            <h3 className="text-base font-semibold text-red-300">
              {isAr ? `حذف ناعم للبند ${deleteTarget.code}؟` : `Soft-Delete ${deleteTarget.code}?`}
            </h3>
            <p className="text-slate-300">
              {isAr
                ? 'تبقى البنود المحذوفة ناعماً في سجل التدقيق ويمكن استعادتها. الفواتير المرحلة والرحلات المسوّاة محمية ضد الحذف.'
                : 'Soft-deleted items remain auditable and can be restored. Posted invoices and settled trips are protected by referential integrity checks.'}
            </p>
            <label className="block space-y-1">
              <span className="text-slate-400">{isAr ? 'سبب الحذف *' : 'Delete Reason *'}</span>
              <input
                type="text"
                required
                minLength={3}
                value={deleteReason}
                onChange={(e) => setDeleteReason(e.target.value)}
                placeholder={isAr ? 'مثال: إدخال مسودة مكرر' : 'e.g. Duplicate draft entry'}
                className="w-full px-3 py-2 bg-[#0B1120] border border-slate-700 rounded text-slate-100"
              />
            </label>
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setDeleteTarget(null)} className="px-3.5 py-2 rounded bg-slate-800 hover:bg-slate-700 text-slate-300">
                {isAr ? 'إلغاء' : 'Cancel'}
              </button>
              <ActionButton type="submit" loading={isLocked(`dc-del:${deleteTarget.id}`)} className="px-4 py-2 rounded bg-red-700 hover:bg-red-600 text-white font-medium">
                {isAr ? 'تأكيد الحذف الناعم' : 'Confirm Soft-Delete'}
              </ActionButton>
            </div>
          </form>
        </div>
      )}

      {/* BULK SOFT DELETE MODAL */}
      {bulkDeleteOpen && (
        <div role="dialog" aria-modal="true" className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4">
          <form onSubmit={handleBulkSoftDelete} className="w-full max-w-md rounded-lg border border-red-900/70 bg-[#0F172A] p-6 space-y-4 text-xs">
            <h3 className="text-base font-semibold text-red-300">
              {isAr ? `حذف ناعم جماعي (${selectedIds.length} بنود)؟` : `Bulk Soft-Delete ${selectedIds.length} Item(s)?`}
            </h3>
            <p className="text-slate-300">
              {isAr
                ? 'سيتم الحذف الناعم لكل بند محدد مع تسجيل السبب في سجل التدقيق. البنود المفوترة أو المسوّاة ستُحمى تلقائياً.'
                : 'Each selected active item will be soft-deleted with an audit entry. Posted invoices and settled trips remain protected.'}
            </p>
            <label className="block space-y-1">
              <span className="text-slate-400">{isAr ? 'سبب الحذف الجماعي *' : 'Bulk Delete Reason *'}</span>
              <input
                type="text"
                required
                minLength={3}
                value={bulkDeleteReason}
                onChange={(e) => setBulkDeleteReason(e.target.value)}
                placeholder={isAr ? 'مثال: تنظيف مسودات غير مستخدمة' : 'e.g. Cleanup obsolete drafts'}
                className="w-full px-3 py-2 bg-[#0B1120] border border-slate-700 rounded text-slate-100"
              />
            </label>
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setBulkDeleteOpen(false)} className="px-3.5 py-2 rounded bg-slate-800 hover:bg-slate-700 text-slate-300">
                {isAr ? 'إلغاء' : 'Cancel'}
              </button>
              <ActionButton type="submit" loading={isLocked('dc-bulk-del')} className="px-4 py-2 rounded bg-red-700 hover:bg-red-600 text-white font-medium">
                {isAr ? 'تأكيد الحذف الجماعي' : 'Confirm Bulk Soft-Delete'}
              </ActionButton>
            </div>
          </form>
        </div>
      )}

      {/* HISTORY DRAWER */}
      {historyData && (
        <div role="dialog" aria-modal="true" className="fixed inset-0 z-50 bg-black/75 flex justify-end">
          <div className="w-full max-w-lg h-full overflow-y-auto bg-[#0F172A] border-s border-slate-700 p-6 space-y-4 text-xs">
            <div className="flex items-center justify-between border-b border-slate-800 pb-3">
              <h3 className="text-base font-semibold text-slate-100">
                {isAr ? `سجل التدقيق والتصحيحات · ${historyData.item.code}` : `Audit & Amendment History · ${historyData.item.code}`}
              </h3>
              <button type="button" aria-label={isAr ? 'إغلاق' : 'Close'} onClick={() => setHistoryData(null)} className="text-slate-400 hover:text-white"><X className="w-4 h-4" /></button>
            </div>
            <div className="space-y-3">
              <h4 className="font-semibold text-slate-300">
                {isAr ? `التصحيحات الرسمية (${historyData.amendments.length})` : `Immutable Amendments (${historyData.amendments.length})`}
              </h4>
              {historyData.amendments.map((a) => (
                <div key={a.id} className="rounded border border-slate-800 bg-[#0B1120] p-3 space-y-1.5">
                  <div className="flex justify-between font-mono text-[11px]">
                    <span className="text-amber-300">v{a.version_before} → v{a.version_after} ({a.approval_status})</span>
                    <span className="text-slate-400">{a.created_at.slice(0, 19)}</span>
                  </div>
                  <div className="text-slate-200">{a.reason}</div>
                  <div className="text-[11px] text-slate-400">
                    {isAr ? 'المنفذ:' : 'Actor:'} {a.actor_email} · {isAr ? 'الفارق:' : 'Delta:'} <span dir="ltr" className="font-mono">${a.delta_usd_equivalent.toFixed(2)}</span>
                  </div>
                  <pre dir="ltr" className="text-[10px] font-mono bg-slate-950/70 p-2 rounded overflow-x-auto text-slate-300">
                    {JSON.stringify(a.diff, null, 2)}
                  </pre>
                </div>
              ))}
              {historyData.amendments.length === 0 && (
                <div className="text-slate-500">
                  {isAr ? 'لم يتم تسجيل تصحيحات رسمية بعد.' : 'No formal amendments recorded yet.'}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* VALIDATED IMPORT WITH DRY-RUN PREVIEW MODAL */}
      {showImport && (
        <div role="dialog" aria-modal="true" className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4 overflow-y-auto">
          <div className="w-full max-w-2xl rounded-lg border border-slate-700 bg-[#0F172A] p-6 space-y-4 text-xs my-auto">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-semibold text-slate-50">
                {isAr ? 'استيراد CSV مُحقق مع معاينة تجريبية' : 'Validated CSV Import with Dry-Run Preview'}
              </h3>
              <button type="button" aria-label={isAr ? 'إغلاق' : 'Close'} onClick={() => setShowImport(false)} className="text-slate-400 hover:text-white"><X className="w-4 h-4" /></button>
            </div>
            <textarea
              rows={6}
              dir="ltr"
              value={importCsvText}
              onChange={(e) => {
                setImportCsvText(e.target.value);
                setImportPreview(null);
              }}
              className="w-full px-3 py-2 font-mono text-[11px] bg-[#0B1120] border border-slate-700 rounded text-slate-100"
            />
            {importPreview && (
              <div className="rounded border border-slate-800 bg-[#0B1120] p-3 space-y-2">
                <div className="flex gap-4 font-mono">
                  <span className="text-slate-300">{isAr ? 'الإجمالي:' : 'Total:'} {importPreview.total_rows}</span>
                  <span className="text-emerald-300">{isAr ? 'صالح:' : 'Valid:'} {importPreview.valid_rows}</span>
                  <span className="text-red-300">{isAr ? 'غير صالح:' : 'Invalid:'} {importPreview.invalid_rows}</span>
                </div>
                <div className="max-h-40 overflow-y-auto space-y-1">
                  {importPreview.preview.map((r) => (
                    <div key={r.row_index} className={`px-2 py-1 rounded text-[11px] flex justify-between ${r.valid ? 'bg-emerald-950/30 text-emerald-200' : 'bg-red-950/40 text-red-200'}`}>
                      <span>{isAr ? `صف ${r.row_index}` : `Row ${r.row_index}`}: {r.code} — {r.name}</span>
                      <span dir="ltr" className="font-mono">{r.valid ? `$${(r.amount_usd_equivalent || 0).toFixed(2)}` : r.errors.join('; ')}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setShowImport(false)} className="px-3.5 py-2 rounded bg-slate-800 hover:bg-slate-700 text-slate-300">
                {isAr ? 'إلغاء' : 'Cancel'}
              </button>
              <ActionButton type="button" loading={isLocked('dc-import:true')} onClick={() => void handleRunImport(true)} className="px-3.5 py-2 rounded border border-sky-600 text-sky-200 hover:bg-sky-900/40">
                {isAr ? 'تشغيل المعاينة التجريبية' : 'Run Dry-Run Preview'}
              </ActionButton>
              <ActionButton
                type="button"
                disabled={!importPreview || importPreview.invalid_rows > 0}
                loading={isLocked('dc-import:false')}
                onClick={() => void handleRunImport(false)}
                className="px-4 py-2 rounded text-white disabled:opacity-40"
                style={{ backgroundColor: 'var(--brand-primary)' }}
              >
                {isAr ? 'اعتماد الصفوف الصالحة' : 'Commit Valid Rows'}
              </ActionButton>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
