import { useEffect, useMemo, useState } from 'react';
import { Bell, CheckCircle2, Globe, Shield, Sliders, XCircle } from 'lucide-react';
import { CurrencyCode, FxRegime, TenantErpSettings, WtsPortalRole } from '../types/erp';
import { useI18n } from '../i18n/I18nContext';
import { createIdempotencyKey, formatApiError, useAsyncLock } from '../hooks/useAsyncLock';
import { useProcessingFeedback } from '../context/ProcessingFeedbackContext';
import { formatCurrencyAmount } from '../utils/fxAndWallets';
import { StickySaveBar } from './ui/StickySaveBar';
import { RequestIdErrorBanner } from './OfflineQueueBanner';
import { notifyWorkspaceMutated } from '../utils/workspaceSync';

interface SettingsControlPanelProps {
  role: WtsPortalRole;
  tenantSlug: string;
  orgName: string;
}

interface RolePermissionSummary {
  role: string;
  label: string;
  label_ar: string;
  can_edit: string[];
  cannot_edit: string[];
}

const DEFAULT_RBAC_MATRIX: RolePermissionSummary[] = [
  {
    role: 'client',
    label: 'Client / Partner Organization',
    label_ar: 'الجهة العميلة أو المانحة',
    can_edit: [
      'Health Facility Name (Items Description)',
      'Hub / Destination (28 locked LTA destinations)',
      'Monthly Quantity (Liter/Mo) & Duration (Months)',
      'Review & Approve Daily Delivery Log, Lab Tests & Green-Light',
    ],
    cannot_edit: [
      'KM Asphalt, KM Non-Asphalt, KM Pumpy (Vendor Input)',
      'Locked Reference Rates & Auto-Calculated Totals',
      'Subcontractor Rates & Vendor Gross Margins (HTTP 403)',
    ],
  },
  {
    role: 'vendor_admin',
    label: 'Vendor Admin (Executing Company)',
    label_ar: 'مدير المقاول الرئيسي (الشركة المنفذة)',
    can_edit: [
      'Road Distances (KM Asphalt, KM Non-Asphalt, KM Pumpy)',
      'Facility Assignments, Subcontractors, Dispatches & Invoices',
      'Workspace Settings, Branding & Formal Audited Amendments (/amend)',
    ],
    cannot_edit: [
      'Direct manual override of locked UNICEF LTA Rates (LRPS-9176019)',
      'Direct override of auto-calculated totals without formal amendment',
      'Closed accounting months without Super Admin reopen',
    ],
  },
  {
    role: 'subcontractor',
    label: 'Subcontractor (Fleet Carrier)',
    label_ar: 'المقاول الفرعي (الأسطول)',
    can_edit: [
      'Log assigned trip / waybill delivery progress & F-04/F-05 proof',
      'View own fleet rates and settlements',
    ],
    cannot_edit: [
      'Client budgets, LTA rates, or margins (HTTP 403)',
      'Sibling subcontractors or unassigned facilities (HTTP 403)',
    ],
  },
  {
    role: 'beneficiary',
    label: 'Beneficiary (Health Facility Site)',
    label_ar: 'المستفيد (المرفق الصحي)',
    can_edit: [
      'View own site deliveries & confirm/sign received liters (single-verify guard)',
    ],
    cannot_edit: [
      'Other sites, financial rates, budgets, or invoices (HTTP 403)',
    ],
  },
  {
    role: 'water_source',
    label: 'Water Source Operator',
    label_ar: 'مشغّل مصدر المياه',
    can_edit: [
      'View fill schedule & confirm tank fill volumes / quality checks',
    ],
    cannot_edit: [
      'Client pricing, subcontractor payouts, or unassigned wells (HTTP 403)',
    ],
  },
];

const INITIAL_SETTINGS: TenantErpSettings = {
  default_language: 'en',
  default_currency: 'USD',
  default_fx_regime: 'SANAA',
  weekend_days: 'Fri-Sat',
  default_tanker_capacity_l: 20000,
  auto_lock_accounting_months: false,
  auto_approve_self_registration: false,
  focal_point_email: '',
  focal_point_phone: '',
  whatsapp_alerts_enabled: true,
  payment_wallets: {
    al_kuraimi: '',
    jawali: '',
    floosak: '',
    onecash: '',
  },
  fx_overrides: {},
  reconciliation_tolerance_pct: 2.0,
  reconciliation_tolerance_m3: 0.5,
  dual_approval_threshold_usd: 5000.0,
  annual_budget_cap_usd: null,
};

export function SettingsControlPanel({
  role,
  orgName,
}: SettingsControlPanelProps) {
  const { t, locale, setLocale } = useI18n();
  const isAr = locale === 'ar';
  const canEditWorkspace = role === 'vendor_admin';
  const { isLocked, runLocked } = useAsyncLock();
  const { runWithFeedback } = useProcessingFeedback();

  const [tab, setTab] = useState<'general' | 'ops' | 'notifications' | 'permissions'>('general');
  const [saved, setSaved] = useState<TenantErpSettings>(INITIAL_SETTINGS);
  const [draft, setDraft] = useState<TenantErpSettings>(INITIAL_SETTINGS);
  const [rbacMatrix, setRbacMatrix] = useState<RolePermissionSummary[]>(DEFAULT_RBAC_MATRIX);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    Promise.all([
      fetch('/api/workspace/settings', { credentials: 'include', headers: { Accept: 'application/json' } })
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null),
      fetch('/api/permissions/matrix', { credentials: 'include', headers: { Accept: 'application/json' } })
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null),
    ]).then(([settingsRes, permRes]) => {
      if (!active) return;
      if (settingsRes && typeof settingsRes === 'object') {
        const merged: TenantErpSettings = {
          ...INITIAL_SETTINGS,
          ...(settingsRes as TenantErpSettings),
          payment_wallets: {
            ...INITIAL_SETTINGS.payment_wallets,
            ...((settingsRes as TenantErpSettings).payment_wallets || {}),
          },
        };
        setSaved(merged);
        setDraft(merged);
      }
      if (permRes && Array.isArray((permRes as { roles?: RolePermissionSummary[] }).roles)) {
        setRbacMatrix((permRes as { roles: RolePermissionSummary[] }).roles);
      }
    });
    return () => {
      active = false;
    };
  }, []);

  const dirtyCount = useMemo(() => {
    if (!canEditWorkspace) return 0;
    let count = 0;
    const keys: Array<keyof TenantErpSettings> = [
      'default_language',
      'default_currency',
      'default_fx_regime',
      'weekend_days',
      'default_tanker_capacity_l',
      'auto_lock_accounting_months',
      'auto_approve_self_registration',
      'focal_point_email',
      'focal_point_phone',
      'whatsapp_alerts_enabled',
      'reconciliation_tolerance_pct',
      'reconciliation_tolerance_m3',
      'dual_approval_threshold_usd',
      'annual_budget_cap_usd',
    ];
    for (const k of keys) {
      if (draft[k] !== saved[k]) count += 1;
    }
    const wDraft = draft.payment_wallets || {};
    const wSaved = saved.payment_wallets || {};
    for (const wk of ['al_kuraimi', 'jawali', 'floosak', 'onecash']) {
      if ((wDraft[wk] || '') !== (wSaved[wk] || '')) count += 1;
    }
    return count;
  }, [canEditWorkspace, draft, saved]);

  async function handleSave() {
    if (!canEditWorkspace || dirtyCount === 0) return;
    await runLocked('save-workspace-settings', async () => {
      setError(null);
      setNotice(null);
      try {
        const updated = await runWithFeedback(
          async () => {
            const res = await fetch('/api/admin/erp-settings', {
              method: 'PATCH',
              credentials: 'include',
              headers: {
                'Content-Type': 'application/json',
                Accept: 'application/json',
                'X-Requested-With': 'XMLHttpRequest',
                'Idempotency-Key': createIdempotencyKey('erp-settings'),
              },
              body: JSON.stringify({
                default_language: draft.default_language,
                default_currency: draft.default_currency,
                default_fx_regime: draft.default_fx_regime,
                weekend_days: draft.weekend_days,
                default_tanker_capacity_l: Number(draft.default_tanker_capacity_l) || 20000,
                auto_lock_accounting_months: Boolean(draft.auto_lock_accounting_months),
                auto_approve_self_registration: Boolean(draft.auto_approve_self_registration),
                focal_point_email: draft.focal_point_email || '',
                focal_point_phone: draft.focal_point_phone || '',
                whatsapp_alerts_enabled: Boolean(draft.whatsapp_alerts_enabled),
                payment_wallets: draft.payment_wallets || {},
                reconciliation_tolerance_pct: Number(draft.reconciliation_tolerance_pct) || 0,
                reconciliation_tolerance_m3: Number(draft.reconciliation_tolerance_m3) || 0,
                dual_approval_threshold_usd: Number(draft.dual_approval_threshold_usd) || 0,
                annual_budget_cap_usd:
                  draft.annual_budget_cap_usd && Number(draft.annual_budget_cap_usd) > 0
                    ? Number(draft.annual_budget_cap_usd)
                    : null,
              }),
            });
            if (!res.ok) {
              const reqId = res.headers.get('x-request-id') || undefined;
              const body = (await res.json().catch(() => ({}))) as { detail?: string; request_id?: string };
              throw new Error(formatApiError(res.status, body.detail, reqId || body.request_id));
            }
            return (await res.json()) as TenantErpSettings;
          },
          {
            label: t('feedback.saving'),
            mode: 'blocking',
            delayShowMs: 0,
            successMessage: isAr ? 'تم حفظ إعدادات مساحة العمل' : 'Workspace settings saved',
          },
        );
        const merged: TenantErpSettings = {
          ...INITIAL_SETTINGS,
          ...updated,
          payment_wallets: { ...INITIAL_SETTINGS.payment_wallets, ...(updated.payment_wallets || {}) },
        };
        setSaved(merged);
        setDraft(merged);
        notifyWorkspaceMutated(['all'], 'SettingsControlPanel');
        if (merged.default_language === 'ar' || merged.default_language === 'en') {
          setLocale(merged.default_language);
        }
        setNotice(isAr ? 'تم حفظ الإعدادات وتطبيقها على مساحة العمل.' : 'Settings saved and applied across this workspace.');
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Unable to save settings.');
      }
    });
  }

  return (
    <div className="space-y-6 pb-8">
      <div className="border-b border-slate-800 pb-4">
        <h2 className="text-2xl font-semibold tracking-tight text-slate-50">{t('settings.title')}</h2>
        <p className="text-xs text-slate-400 mt-1">
          {t('settings.subtitle')} · <span className="text-slate-200 font-medium">{orgName}</span>
        </p>
      </div>

      {/* Section Tabs */}
      <div className="flex flex-wrap gap-1.5 bg-[#0F172A] border border-slate-800 rounded-lg p-1 text-xs">
        <button
          type="button"
          onClick={() => setTab('general')}
          className={`inline-flex items-center gap-1.5 px-3.5 py-2 rounded-md font-medium ${tab === 'general' ? 'bg-sky-600 text-white' : 'text-slate-300 hover:text-white'}`}
        >
          <Globe className="w-3.5 h-3.5" />
          {isAr ? 'عام وإقليمي' : 'General & Regional'}
        </button>
        <button
          type="button"
          onClick={() => setTab('ops')}
          className={`inline-flex items-center gap-1.5 px-3.5 py-2 rounded-md font-medium ${tab === 'ops' ? 'bg-sky-600 text-white' : 'text-slate-300 hover:text-white'}`}
        >
          <Sliders className="w-3.5 h-3.5" />
          {isAr ? 'التشغيل وحدود المطابقة' : 'Operations & Tolerance'}
        </button>
        <button
          type="button"
          onClick={() => setTab('notifications')}
          className={`inline-flex items-center gap-1.5 px-3.5 py-2 rounded-md font-medium ${tab === 'notifications' ? 'bg-sky-600 text-white' : 'text-slate-300 hover:text-white'}`}
        >
          <Bell className="w-3.5 h-3.5" />
          {isAr ? 'الإشعارات والمحافظ المحلية' : 'Notifications & Wallets'}
        </button>
        <button
          type="button"
          onClick={() => setTab('permissions')}
          className={`inline-flex items-center gap-1.5 px-3.5 py-2 rounded-md font-medium ${tab === 'permissions' ? 'bg-sky-600 text-white' : 'text-slate-300 hover:text-white'}`}
        >
          <Shield className="w-3.5 h-3.5" />
          {isAr ? 'مصفوفة الصلاحيات (v9)' : 'Permissions Matrix (v9)'}
        </button>
      </div>

      {!canEditWorkspace && (
        <div className="rounded-lg border border-sky-800/60 bg-sky-950/30 px-4 py-2.5 text-xs text-sky-200">
          {isAr
            ? 'أنت تستعرض إعدادات مساحة العمل للقراءة فقط. يمكنك تبديل لغة واجهتك الشخصية ومراجعة صلاحيات دورك أدناه.'
            : 'Workspace configuration is managed by Vendor Admin. You can switch your personal UI language and review the v9 role permissions matrix below.'}
        </div>
      )}

      {notice && (
        <p role="status" className="text-xs text-emerald-300 bg-emerald-950/40 border border-emerald-900/70 rounded-md px-4 py-2.5">
          {notice}
        </p>
      )}
      <RequestIdErrorBanner error={error} />

      {/* TAB 1: GENERAL & REGIONAL */}
      {tab === 'general' && (
        <div className="border border-slate-800 rounded-lg bg-[#0F172A] p-6 space-y-5 text-xs max-w-3xl">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <label className="space-y-1.5">
              <span className="text-slate-300 font-medium">{isAr ? 'اللغة الافتراضية' : 'Default Language'}</span>
              <select
                value={canEditWorkspace ? (draft.default_language || 'en') : locale}
                onChange={(e) => {
                  const next = e.target.value as 'en' | 'ar';
                  if (canEditWorkspace) setDraft((prev) => ({ ...prev, default_language: next }));
                  else setLocale(next);
                }}
                className="w-full px-3 py-2 bg-[#0B1120] border border-slate-700 rounded-md text-slate-100"
              >
                <option value="en">English (LTR)</option>
                <option value="ar">العربية (RTL)</option>
              </select>
            </label>

            <label className="space-y-1.5">
              <span className="text-slate-300 font-medium">{isAr ? 'العملة الافتراضية ونطاق الصرف' : 'Default Currency & Yemen FX Regime'}</span>
              <select
                disabled={!canEditWorkspace}
                value={`${draft.default_currency}:${draft.default_fx_regime}`}
                onChange={(e) => {
                  const [cur, reg] = e.target.value.split(':');
                  setDraft((prev) => ({
                    ...prev,
                    default_currency: cur as CurrencyCode,
                    default_fx_regime: reg as FxRegime,
                  }));
                }}
                className="w-full px-3 py-2 font-mono bg-[#0B1120] border border-slate-700 rounded-md text-slate-100 disabled:opacity-60"
              >
                <option value="USD:STANDARD">USD — Base Reporting Currency</option>
                <option value="YER:SANAA">YER (SANAA Regime)</option>
                <option value="YER:ADEN">YER (ADEN Regime)</option>
                <option value="SAR:STANDARD">SAR — Saudi Riyal</option>
              </select>
            </label>

            <label className="space-y-1.5">
              <span className="text-slate-300 font-medium">{isAr ? 'أيام عطلة نهاية الأسبوع' : 'Operational Weekend Days'}</span>
              <select
                disabled={!canEditWorkspace}
                value={draft.weekend_days || 'Fri-Sat'}
                onChange={(e) =>
                  setDraft((prev) => ({
                    ...prev,
                    weekend_days: e.target.value as 'Fri-Sat' | 'Sat-Sun' | 'Fri',
                  }))
                }
                className="w-full px-3 py-2 bg-[#0B1120] border border-slate-700 rounded-md text-slate-100 disabled:opacity-60"
              >
                <option value="Fri-Sat">Fri–Sat (Yemen Standard Default)</option>
                <option value="Fri">Friday Only</option>
                <option value="Sat-Sun">Sat–Sun (International)</option>
              </select>
            </label>

            <div className="space-y-1.5">
              <span className="text-slate-300 font-medium">{isAr ? 'تنسيق الأرقام والعملات' : 'Number Formatting (tabular-nums / LTR)'}</span>
              <div dir="ltr" className="px-3 py-2 bg-[#0B1120] border border-slate-800 rounded-md font-mono tabular-nums text-sky-300">
                {formatCurrencyAmount(12450.75, 'USD')} · {formatCurrencyAmount(6661150, 'YER')}
              </div>
            </div>
          </div>

          <div className="border-t border-slate-800 pt-4">
            <label className="inline-flex items-start gap-2.5 cursor-pointer">
              <input
                type="checkbox"
                disabled={!canEditWorkspace}
                checked={Boolean(draft.auto_approve_self_registration)}
                onChange={(e) =>
                  setDraft((prev) => ({ ...prev, auto_approve_self_registration: e.target.checked }))
                }
                className="mt-0.5 rounded border-slate-600 bg-[#0B1120]"
              />
              <span>
                <span className="block font-medium text-slate-100">{t('regQueue.autoApproveLabel')}</span>
                <span className="block text-[11px] text-slate-400">{t('regQueue.autoApproveDesc')}</span>
              </span>
            </label>
          </div>
        </div>
      )}

      {/* TAB 2: OPERATIONS & TOLERANCE */}
      {tab === 'ops' && (
        <div className="border border-slate-800 rounded-lg bg-[#0F172A] p-6 space-y-5 text-xs max-w-3xl">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <label className="space-y-1.5">
              <span className="text-slate-300 font-medium">{isAr ? 'سعة الصهريج الافتراضية (لتر)' : 'Default Tanker Capacity (Liters)'}</span>
              <input
                type="number"
                dir="ltr"
                min={1000}
                max={200000}
                step={1000}
                disabled={!canEditWorkspace}
                value={draft.default_tanker_capacity_l ?? 20000}
                onChange={(e) =>
                  setDraft((prev) => ({ ...prev, default_tanker_capacity_l: Number(e.target.value) || 20000 }))
                }
                className="w-full px-3 py-2 font-mono tabular-nums bg-[#0B1120] border border-slate-700 rounded-md text-slate-100 disabled:opacity-60"
              />
            </label>

            <label className="space-y-1.5">
              <span className="text-slate-300 font-medium">{isAr ? 'حد الموافقة المزدوجة (دولار)' : 'Dual-Approval Maker-Checker Threshold (USD)'}</span>
              <input
                type="number"
                dir="ltr"
                min={0}
                step={100}
                disabled={!canEditWorkspace}
                value={draft.dual_approval_threshold_usd}
                onChange={(e) =>
                  setDraft((prev) => ({ ...prev, dual_approval_threshold_usd: Number(e.target.value) || 0 }))
                }
                className="w-full px-3 py-2 font-mono tabular-nums bg-[#0B1120] border border-slate-700 rounded-md text-slate-100 disabled:opacity-60"
              />
            </label>

            <label className="space-y-1.5 sm:col-span-2">
              <span className="text-slate-300 font-medium">
                {isAr ? 'السقف السنوي لميزانية العقد (دولار — اختياري)' : 'Annual Contract Budget Cap (USD — optional)'}
              </span>
              <input
                type="number"
                dir="ltr"
                min={0}
                step={1000}
                disabled={!canEditWorkspace}
                placeholder={isAr ? 'اتركه فارغاً لاستخدام الميزانية المتعاقد عليها تلقائياً' : 'Leave blank to fall back to active Contracted Budget'}
                value={draft.annual_budget_cap_usd ?? ''}
                onChange={(e) =>
                  setDraft((prev) => ({
                    ...prev,
                    annual_budget_cap_usd: e.target.value === '' ? null : Math.max(0, Number(e.target.value) || 0),
                  }))
                }
                className="w-full px-3 py-2 font-mono tabular-nums bg-[#0B1120] border border-slate-700 rounded-md text-slate-100 disabled:opacity-60"
              />
            </label>

            <label className="space-y-1.5">
              <span className="text-slate-300 font-medium">{isAr ? 'هامش تفاوت مطابقة الفواتير (%)' : 'Waybill-to-Invoice Qty Tolerance (%)'}</span>
              <input
                type="number"
                dir="ltr"
                min={0}
                max={100}
                step={0.1}
                disabled={!canEditWorkspace}
                value={draft.reconciliation_tolerance_pct}
                onChange={(e) =>
                  setDraft((prev) => ({ ...prev, reconciliation_tolerance_pct: Number(e.target.value) || 0 }))
                }
                className="w-full px-3 py-2 font-mono tabular-nums bg-[#0B1120] border border-slate-700 rounded-md text-slate-100 disabled:opacity-60"
              />
            </label>

            <label className="space-y-1.5">
              <span className="text-slate-300 font-medium">{isAr ? 'هامش التفاوت بالمتر المكعب (m³)' : 'Waybill-to-Invoice Qty Tolerance (m³)'}</span>
              <input
                type="number"
                dir="ltr"
                min={0}
                step={0.1}
                disabled={!canEditWorkspace}
                value={draft.reconciliation_tolerance_m3}
                onChange={(e) =>
                  setDraft((prev) => ({ ...prev, reconciliation_tolerance_m3: Number(e.target.value) || 0 }))
                }
                className="w-full px-3 py-2 font-mono tabular-nums bg-[#0B1120] border border-slate-700 rounded-md text-slate-100 disabled:opacity-60"
              />
            </label>
          </div>

          <label className="flex items-center gap-2.5 text-slate-200 cursor-pointer pt-2 border-t border-slate-800">
            <input
              type="checkbox"
              disabled={!canEditWorkspace}
              checked={Boolean(draft.auto_lock_accounting_months)}
              onChange={(e) =>
                setDraft((prev) => ({ ...prev, auto_lock_accounting_months: e.target.checked }))
              }
            />
            <span>
              {isAr
                ? 'إغلاق الفترات المحاسبية تلقائياً في نهاية كل شهر لمنع التعديلات بأثر رجعي'
                : 'Auto-lock accounting months on month-end close (requires Super Admin reopen)'}
            </span>
          </label>
        </div>
      )}

      {/* TAB 3: NOTIFICATIONS & LOCAL WALLETS */}
      {tab === 'notifications' && (
        <div className="border border-slate-800 rounded-lg bg-[#0F172A] p-6 space-y-5 text-xs max-w-3xl">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <label className="space-y-1.5">
              <span className="text-slate-300 font-medium">{isAr ? 'البريد الإلكتروني لضابط الاتصال' : 'Focal Point Email'}</span>
              <input
                type="email"
                dir="ltr"
                disabled={!canEditWorkspace}
                value={draft.focal_point_email || ''}
                onChange={(e) => setDraft((prev) => ({ ...prev, focal_point_email: e.target.value }))}
                placeholder="ops@company.ye"
                className="w-full px-3 py-2 bg-[#0B1120] border border-slate-700 rounded-md text-slate-100 disabled:opacity-60"
              />
            </label>

            <label className="space-y-1.5">
              <span className="text-slate-300 font-medium">{isAr ? 'رقم هاتف / واتساب ضابط الاتصال' : 'Focal Point Phone / WhatsApp'}</span>
              <input
                type="text"
                dir="ltr"
                disabled={!canEditWorkspace}
                value={draft.focal_point_phone || ''}
                onChange={(e) => setDraft((prev) => ({ ...prev, focal_point_phone: e.target.value }))}
                placeholder="+967 77X XXX XXX"
                className="w-full px-3 py-2 font-mono bg-[#0B1120] border border-slate-700 rounded-md text-slate-100 disabled:opacity-60"
              />
            </label>
          </div>

          <label className="flex items-center gap-2.5 text-slate-200 cursor-pointer">
            <input
              type="checkbox"
              disabled={!canEditWorkspace}
              checked={Boolean(draft.whatsapp_alerts_enabled)}
              onChange={(e) => setDraft((prev) => ({ ...prev, whatsapp_alerts_enabled: e.target.checked }))}
            />
            <span>
              {isAr
                ? 'تفعيل إشعارات واتساب لحالات الطوارئ (CAPA) وتأكيدات الاستلام'
                : 'Enable WhatsApp alerts for CAPA incidents, lab approvals & delivery confirmations'}
            </span>
          </label>

          <div className="border-t border-slate-800 pt-4 space-y-3">
            <h3 className="text-sm font-semibold text-slate-100">
              {isAr ? 'حسابات المحافظ المحلية المعروضة على الفواتير' : 'Yemeni Local Wallet & Bank Display Accounts'}
            </h3>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              {[
                { key: 'al_kuraimi', label: 'Al-Kuraimi / mKuraimi Account' },
                { key: 'jawali', label: 'Jawali Wallet ID' },
                { key: 'floosak', label: 'Floosak Wallet ID' },
                { key: 'onecash', label: 'ONE Cash Wallet ID' },
              ].map((w) => (
                <label key={w.key} className="space-y-1">
                  <span className="text-slate-400">{w.label}</span>
                  <input
                    type="text"
                    dir="ltr"
                    disabled={!canEditWorkspace}
                    value={draft.payment_wallets?.[w.key] || ''}
                    onChange={(e) =>
                      setDraft((prev) => ({
                        ...prev,
                        payment_wallets: { ...(prev.payment_wallets || {}), [w.key]: e.target.value },
                      }))
                    }
                    placeholder="Account / Wallet number"
                    className="w-full px-3 py-2 font-mono bg-[#0B1120] border border-slate-700 rounded-md text-slate-100 disabled:opacity-60"
                  />
                </label>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* TAB 4: V9 ROLE & ACTION PERMISSIONS MATRIX */}
      {tab === 'permissions' && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 text-xs">
          {rbacMatrix.map((entry) => (
            <div key={entry.role} className="border border-slate-800 rounded-lg bg-[#0F172A] p-4 space-y-3">
              <div className="flex items-center justify-between border-b border-slate-800 pb-2">
                <div className="font-semibold text-slate-100">
                  {isAr ? entry.label_ar : entry.label}
                </div>
                <span className="px-2 py-0.5 rounded-full bg-slate-800 font-mono text-[10px] text-sky-300">
                  {entry.role}
                </span>
              </div>
              <div className="space-y-1.5">
                <div className="text-[11px] font-semibold text-emerald-300 flex items-center gap-1">
                  <CheckCircle2 className="w-3.5 h-3.5" />
                  {isAr ? 'مسموح بالتعديل / الإجراء' : 'Can Edit / Perform'}
                </div>
                <ul className="space-y-1 text-slate-300 ps-4 list-disc">
                  {entry.can_edit.map((item) => (
                    <li key={item}>{item}</li>
                  ))}
                </ul>
              </div>
              <div className="space-y-1.5 pt-2 border-t border-slate-800/80">
                <div className="text-[11px] font-semibold text-red-300 flex items-center gap-1">
                  <XCircle className="w-3.5 h-3.5" />
                  {isAr ? 'مقفل / ممنوع (HTTP 403)' : 'Locked / Blocked (HTTP 403)'}
                </div>
                <ul className="space-y-1 text-slate-400 ps-4 list-disc">
                  {entry.cannot_edit.map((item) => (
                    <li key={item}>{item}</li>
                  ))}
                </ul>
              </div>
            </div>
          ))}
        </div>
      )}

      <StickySaveBar
        dirtyCount={dirtyCount}
        saving={isLocked('save-workspace-settings')}
        onSave={handleSave}
        onDiscard={() => {
          setDraft(saved);
          setError(null);
          setNotice(null);
        }}
      />
    </div>
  );
}
