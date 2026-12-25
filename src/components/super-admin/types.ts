import {
  createIdempotencyKey,
  emitSessionExpired,
  fetchGetWithRetry,
  formatApiError,
} from '../../hooks/useAsyncLock';

export type PlatformRole = 'owner' | 'billing_ops' | 'support_readonly';
export type SaLocale = 'en' | 'ar';
export type SaSection =
  | 'overview'
  | 'tenants'
  | 'onboarding'
  | 'billing'
  | 'announcements'
  | 'database'
  | 'audit'
  | 'security';

export interface SuperAdminUser {
  id: string;
  email: string;
  full_name: string;
  role: string;
  canonical_role: string;
  platform_role: PlatformRole;
  totp_enabled: boolean;
  session_version: number;
  host: string;
}

export interface PlatformOverview {
  tenant_counts: {
    total: number;
    active: number;
    trial: number;
    past_due: number;
    suspended: number;
    archived: number;
  };
  mrr_usd: number;
  arr_usd: number;
  pending_onboarding_count: number;
  pending_payments_count: number;
  expiring_subscriptions: Array<{
    slug: string;
    org_name: string;
    plan_tier: string;
    subscription_status: string;
    current_period_end: string;
    days_remaining: number;
  }>;
  aggregate_facilities: number;
  aggregate_subcontractors: number;
  health: {
    api_status: string;
    db_latency_ms: number;
    disk_total_gb: number;
    disk_used_gb: number;
    disk_free_gb: number;
    disk_used_pct: number;
    latest_backup_at: string | null;
    latest_backup_age_hours?: number | null;
    backup_stale?: boolean;
    backup_verified_count?: number;
    ssl_cert_expires_at: string | null;
    ssl_days_remaining: number | null;
    ssl_subject: string | null;
  };
}

export interface PlatformTenantSummary {
  id: string;
  slug: string;
  subdomain: string;
  db_name: string;
  org_name: string;
  logo_url: string;
  favicon_url: string;
  brand_primary: string;
  brand_secondary: string;
  brand_accent: string;
  plan_tier: string;
  billing_cycle: string;
  subscription_status: 'trial' | 'active' | 'past_due' | 'suspended' | 'archived';
  is_active: boolean;
  db_size_bytes: number;
  facility_count: number;
  subcontractor_count: number;
  user_count: number;
  max_facilities: number;
  max_subcontractors: number;
  max_users: number;
  max_storage_mb: number;
  max_facilities_override: number | null;
  max_subcontractors_override: number | null;
  max_users_override: number | null;
  max_storage_mb_override: number | null;
  current_period_end: string | null;
  grace_period_ends_at: string | null;
  last_activity_at: string | null;
  feature_flags: Record<string, boolean>;
  archived_at: string | null;
  archive_reason: string | null;
  created_at: string;
  updated_at: string;
}

export interface PlatformTenantUser {
  id: string;
  email: string;
  full_name: string;
  role: string;
  org_name: string;
  is_active: boolean;
  created_at: string;
}

export interface PlatformAuditLog {
  id: string;
  actor_email: string;
  actor_role: string;
  action: string;
  target_tenant: string | null;
  before_state: Record<string, unknown> | null;
  after_state: Record<string, unknown> | null;
  reason: string | null;
  ip_address: string | null;
  request_id?: string | null;
  created_at: string;
}

export interface PlatformTenantDetail {
  tenant: PlatformTenantSummary;
  usage_metrics: {
    facilities: number;
    subcontractors: number;
    clients: number;
    deliveries: number;
    dispatch_trips: number;
    users: number;
    db_size_bytes: number;
    reachable: boolean;
  };
  subscription: {
    id: string | null;
    plan_tier: string;
    plan_name: string;
    monthly_price_usd: number;
    billing_cycle: string;
    status: string;
    current_period_start: string | null;
    current_period_end: string | null;
    grace_period_ends_at: string | null;
  };
  users: PlatformTenantUser[];
  payments: Array<{
    id: string;
    amount_usd: number;
    payment_method: string;
    payment_method_other: string | null;
    payment_ref: string | null;
    receipt_ref: string | null;
    status: string;
    notes: string | null;
    rejection_reason: string | null;
    verified_at: string | null;
    created_at: string;
  }>;
  recent_audit_logs: PlatformAuditLog[];
}

export interface DomainVerifyResult {
  slug: string;
  subdomain: string;
  dns_resolved: boolean;
  resolved_ips: string[];
  https_reachable: boolean;
  https_status: number | null;
  tenant_info_ok: boolean;
  tenant_info_org: string | null;
  og_title: string | null;
  og_image: string | null;
  checked_at: string;
}

export interface OnboardingRequestRow {
  id: string;
  slug: string;
  org_name: string;
  tax_id: string;
  admin_email: string;
  admin_full_name?: string;
  plan_code: string;
  billing_cycle?: string;
  status: string;
  rejection_reason?: string | null;
  created_at: string;
}

export interface PlatformPaymentRow {
  id: string;
  tenant_id: string;
  tenant_slug: string;
  tenant_org_name: string;
  plan_tier: string;
  amount_usd: number;
  currency?: string;
  amount_original?: number | null;
  fx_regime?: string;
  fx_rate_to_usd?: number;
  amount_usd_equivalent?: number | null;
  payment_method: string;
  payment_method_other: string | null;
  wallet_provider?: string | null;
  sender_name?: string | null;
  sender_phone_or_wallet_id?: string | null;
  transfer_ref?: string | null;
  exchange_office?: string | null;
  payment_ref: string | null;
  receipt_url: string | null;
  receipt_attachment_ref?: string | null;
  receipt_ref: string | null;
  billing_cycle: string | null;
  status: 'pending' | 'verified' | 'rejected';
  notes: string | null;
  rejection_reason: string | null;
  verified_by_email: string | null;
  verified_at: string | null;
  created_at: string;
}

export interface PlatformFxRateRow {
  id: string;
  base_currency: string;
  quote_currency: string;
  fx_regime: 'STANDARD' | 'SANAA' | 'ADEN';
  rate_to_usd: number;
  effective_at: string;
  source: string;
  notes: string | null;
  created_by: string;
  is_active: boolean;
  created_at: string;
}

export interface PlatformBillingPlan {
  id: number;
  code: string;
  name: string;
  monthly_price_usd: number;
  annual_price_usd: number;
  max_facilities: number;
  max_subcontractors: number;
  max_users: number;
  max_storage_mb: number;
  features_json: Record<string, unknown>;
  is_active: boolean;
}

export interface PlatformDbStatus {
  master_db: {
    db_name: string;
    table_count: number;
    size_bytes: number;
    migration_version: string;
  };
  active_connections: number;
  tenant_databases: Array<{
    slug: string;
    db_name: string;
    subscription_status: string;
    table_count: number;
    size_bytes: number;
    migration_version: string;
    migration_status: string;
  }>;
}

export interface PlatformBackupRow {
  id: string;
  tenant_slug: string;
  db_name: string;
  file_path: string;
  file_size_bytes: number;
  sha256: string | null;
  status: string;
  created_by: string;
  notes: string | null;
  created_at: string;
}

export interface PlatformAnnouncementRow {
  id: string;
  title: string;
  message: string;
  severity: 'info' | 'warning' | 'maintenance';
  target_scope: 'global' | 'plan' | 'tenant';
  target_value: string | null;
  is_active: boolean;
  dismissible: boolean;
  starts_at: string | null;
  ends_at: string | null;
  created_by: string;
  created_at: string;
  updated_at: string;
}

export interface PlatformOperatorRow {
  id: string;
  email: string;
  full_name: string;
  platform_role: PlatformRole;
  totp_enabled: boolean;
  is_active: boolean;
  last_login_at: string | null;
  created_at: string;
}

export function getPlatformApiBase(): string {
  const env = (import.meta as unknown as { env?: Record<string, string | undefined> }).env;
  const raw = env?.VITE_API_BASE_URL ?? '';
  return raw ? raw.replace(/\/$/, '') : '';
}

export type SaFetchResult<T> =
  | { ok: true; data: T; error?: never; status?: number; requestId?: string; replayed?: boolean }
  | { ok: false; data?: never; error: string; status: number; requestId?: string; replayed?: boolean };

export async function saFetch<T>(
  path: string,
  options: RequestInit & { idempotencyKey?: string } = {},
): Promise<SaFetchResult<T>> {
  try {
    const method = (options.method || 'GET').toUpperCase();
    const { idempotencyKey, ...fetchOpts } = options;
    const headers: Record<string, string> = {
      Accept: 'application/json',
      ...(fetchOpts.body ? { 'Content-Type': 'application/json' } : {}),
      ...(method !== 'GET' ? { 'X-Requested-With': 'XMLHttpRequest' } : {}),
      ...(method === 'POST'
        ? { 'Idempotency-Key': idempotencyKey || createIdempotencyKey(path) }
        : {}),
      ...((fetchOpts.headers as Record<string, string>) || {}),
    };
    const url = `${getPlatformApiBase()}${path}`;
    const reqInit: RequestInit = {
      ...fetchOpts,
      method,
      credentials: 'include',
      headers,
      signal: fetchOpts.signal ?? AbortSignal.timeout(15000),
    };
    const res = method === 'GET' ? await fetchGetWithRetry(url, reqInit, 2) : await fetch(url, reqInit);
    const requestId = res.headers.get('x-request-id') || undefined;
    const replayed = res.headers.get('x-idempotent-replayed') === 'true';
    const text = await res.text();
    let parsed: Record<string, unknown> = {};
    if (text) {
      try {
        parsed = JSON.parse(text) as Record<string, unknown>;
      } catch {
        parsed = {};
      }
    }
    const resolvedReqId = requestId || (parsed.request_id ? String(parsed.request_id) : undefined);
    if (!res.ok) {
      if (
        res.status === 401 &&
        !path.startsWith('/api/platform/auth/login') &&
        !path.startsWith('/api/platform/auth/me')
      ) {
        emitSessionExpired({ scope: 'platform', reason: String(parsed.detail || '') });
      }
      return {
        ok: false,
        error: formatApiError(res.status, parsed.detail ? String(parsed.detail) : undefined, resolvedReqId),
        status: res.status,
        requestId: resolvedReqId,
      };
    }
    return {
      ok: true,
      data: parsed as unknown as T,
      status: res.status,
      requestId: resolvedReqId,
      replayed,
    };
  } catch {
    return {
      ok: false,
      error: formatApiError(0, 'Network error or timeout while contacting control plane API.'),
      status: 0,
    };
  }
}

export function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let idx = 0;
  let val = bytes;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  return `${val.toFixed(idx === 0 ? 0 : 1)} ${units[idx]}`;
}

export function formatShortDate(iso: string | null | undefined): string {
  if (!iso) return '—';
  return String(iso).slice(0, 10);
}

export function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  return String(iso).replace('T', ' ').slice(0, 19);
}

export function statusBadgeClass(status: string): string {
  switch (status) {
    case 'active':
    case 'verified':
    case 'completed':
    case 'approved':
    case 'provisioned':
      return 'bg-emerald-950/70 text-emerald-300 border border-emerald-800/70';
    case 'trial':
    case 'pending':
    case 'pending_review':
    case 'info':
      return 'bg-sky-950/70 text-sky-300 border border-sky-800/70';
    case 'past_due':
    case 'warning':
      return 'bg-amber-950/70 text-amber-300 border border-amber-800/70';
    case 'suspended':
    case 'rejected':
    case 'failed':
    case 'maintenance':
      return 'bg-red-950/70 text-red-300 border border-red-800/70';
    default:
      return 'bg-slate-800 text-slate-300 border border-slate-700';
  }
}

export const SA_LABELS: Record<SaLocale, Record<string, string>> = {
  en: {
    brandTitle: 'WTS ERP Control Plane',
    brandSubtitle: 'Platform Super Admin',
    navOverview: 'Overview',
    navTenants: 'Tenants',
    navOnboarding: 'Onboarding Queue',
    navBilling: 'Billing & Payments',
    navAnnouncements: 'Announcements',
    navDatabase: 'Database & Backups',
    navAudit: 'Audit Logs',
    navSecurity: 'Security & Account',
    refresh: 'Refresh',
    signOut: 'Sign Out',
    provisionTenant: '+ Provision Tenant',
  },
  ar: {
    brandTitle: 'لوحة تحكم منصة WTS ERP',
    brandSubtitle: 'المشرف العام للمنصة',
    navOverview: 'نظرة عامة',
    navTenants: 'المستأجرون',
    navOnboarding: 'طلبات التسجيل',
    navBilling: 'الفوترة والمدفوعات',
    navAnnouncements: 'الإعلانات والتنبيهات',
    navDatabase: 'قواعد البيانات والنسخ',
    navAudit: 'سجل التدقيق',
    navSecurity: 'الأمان والحساب',
    refresh: 'تحديث',
    signOut: 'تسجيل الخروج',
    provisionTenant: '+ تهيئة مستأجر',
  },
};
