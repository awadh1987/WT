import { ProvisionedTenant, ROOT_DOMAIN, deriveTenantDbName } from '../data/phase1Schema';
import { AccessAuditLog, BankDetails, TenantWorkspaceData } from '../types/erp';
import { createAuditEntry } from './wtsFivePortal';

export type VendorOnboardingStatus =
  | 'pending_review'
  | 'approved'
  | 'rejected'
  | 'provisioned'
  | 'suspended';

export type VendorInvitePreference = 'password' | 'invite_link';

export const RESERVED_VENDOR_SLUGS = new Set([
  'www',
  'admin',
  'api',
  'vendor',
  'wac',
  'root',
  'master',
  'platform',
  'mail',
  'smtp',
  'portal',
  'auth',
  'app',
  'static',
  'cdn',
  'docs',
  'status',
  'billing',
  'support',
  'postgres',
  'redis',
  'localhost',
]);

const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

export interface VendorOnboardingRequest {
  id: string;
  slug: string;
  orgName: string;
  taxId: string;
  adminFullName: string;
  adminEmail: string;
  invitePreference: VendorInvitePreference;
  /** Never store plaintext passwords in requests or browser storage. */
  hasPasswordConfigured: boolean;
  bankDetails?: Partial<BankDetails>;
  logoUrl: string;
  brandPrimary: string;
  brandSecondary: string;
  brandAccent: string;
  planCode: 'starter' | 'pro' | 'enterprise';
  billingCycle: string;
  billingCycleOther?: string;
  status: VendorOnboardingStatus;
  emailVerified: boolean;
  emailVerificationHook: 'queued' | 'verified';
  provisionedDbName?: string;
  provisionedSubdomain?: string;
  rejectionReason?: string;
  reviewedBy?: string;
  reviewedAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface CreateOnboardingParams {
  orgName: string;
  slug: string;
  taxId: string;
  adminFullName: string;
  adminEmail: string;
  invitePreference: VendorInvitePreference;
  adminPassword?: string;
  bankDetails?: Partial<BankDetails>;
  logoUrl?: string;
  brandPrimary?: string;
  brandSecondary?: string;
  brandAccent?: string;
  planCode?: 'starter' | 'pro' | 'enterprise';
  billingCycle?: string;
  billingCycleOther?: string;
  existingSlugs: string[];
  nowIso?: string;
}

export function validateVendorOnboardingSlug(
  rawSlug: string,
  existingSlugs: string[] = [],
): { valid: boolean; normalized: string; error?: string } {
  const normalized = (rawSlug || '').trim().toLowerCase();
  if (!normalized || normalized.length < 2) {
    return { valid: false, normalized, error: 'Vendor slug must be at least 2 characters.' };
  }
  if (!SLUG_RE.test(normalized)) {
    return {
      valid: false,
      normalized,
      error: 'Use 2–32 lowercase letters, digits, or single internal hyphens (DNS/SQL safe).',
    };
  }
  if (normalized.includes('--')) {
    return { valid: false, normalized, error: 'Consecutive hyphens are not allowed in vendor slugs.' };
  }
  if (RESERVED_VENDOR_SLUGS.has(normalized)) {
    return {
      valid: false,
      normalized,
      error: `Vendor slug '${normalized}' is reserved and cannot be registered.`,
    };
  }
  const taken = new Set(existingSlugs.map((s) => s.trim().toLowerCase()).filter(Boolean));
  if (taken.has(normalized)) {
    return {
      valid: false,
      normalized,
      error: `Vendor slug '${normalized}' is already taken or pending review.`,
    };
  }
  return { valid: true, normalized };
}

function isSafeLogoUrl(raw?: string): boolean {
  const trimmed = (raw || '').trim();
  if (!trimmed) return true;
  if (trimmed.startsWith('/')) return !trimmed.startsWith('//');
  try {
    const u = new URL(trimmed);
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch {
    return false;
  }
}

export function createVendorOnboardingRequest(
  params: CreateOnboardingParams,
):
  | { ok: true; request: VendorOnboardingRequest; audit: AccessAuditLog }
  | { ok: false; error: string; audit: AccessAuditLog } {
  const nowIso = params.nowIso ?? new Date().toISOString();
  const normalizedSlugPreview = (params.slug || '').trim().toLowerCase();

  const deny = (error: string) => ({
    ok: false as const,
    error,
    audit: createAuditEntry({
      tenantId: 'platform_master',
      actorRole: 'super_admin',
      action: 'onboarding.requested',
      resourceType: 'vendor_onboarding_request',
      resourceId: normalizedSlugPreview || undefined,
      outcome: 'denied',
      reason: error,
    }),
  });

  const slugCheck = validateVendorOnboardingSlug(params.slug, params.existingSlugs);
  if (!slugCheck.valid) {
    return deny(slugCheck.error ?? 'Invalid vendor slug.');
  }
  if (!params.orgName.trim()) {
    return deny('Legal company/vendor name is required.');
  }
  if (!params.taxId.trim()) {
    return deny('Tax ID / Commercial / UNGM registration number is required.');
  }
  if (!params.adminFullName.trim()) {
    return deny('Primary administrator full name is required.');
  }
  const email = params.adminEmail.trim().toLowerCase();
  if (!EMAIL_RE.test(email)) {
    return deny('A valid primary administrator email is required.');
  }
  if (params.invitePreference === 'password') {
    const pw = params.adminPassword ?? '';
    if (pw.length < 10) {
      return deny('Initial administrator password must be at least 10 characters.');
    }
  }
  const primary = (params.brandPrimary || '#0F766E').trim();
  const secondary = (params.brandSecondary || '#0284C7').trim();
  const accent = (params.brandAccent || '#D97706').trim();
  if (!HEX_COLOR_RE.test(primary) || !HEX_COLOR_RE.test(secondary) || !HEX_COLOR_RE.test(accent)) {
    return deny('Brand colors must be valid 6-digit hex values (e.g. #0F766E).');
  }
  if (!isSafeLogoUrl(params.logoUrl)) {
    return deny('Logo URL must be a relative path or an http/https URL.');
  }
  const cycle = (params.billingCycle || 'monthly').trim().toLowerCase();
  if (cycle === 'other' && !(params.billingCycleOther || '').trim()) {
    return deny('Specify a custom billing cycle when "Other" is selected.');
  }

  const request: VendorOnboardingRequest = {
    id: `onb-${Date.now()}-${slugCheck.normalized}`,
    slug: slugCheck.normalized,
    orgName: params.orgName.trim(),
    taxId: params.taxId.trim(),
    adminFullName: params.adminFullName.trim(),
    adminEmail: email,
    invitePreference: params.invitePreference,
    hasPasswordConfigured: params.invitePreference === 'password',
    bankDetails: params.bankDetails
      ? {
          bankName: params.bankDetails.bankName?.trim() || '',
          accountName: params.bankDetails.accountName?.trim() || '',
          accountNumber: params.bankDetails.accountNumber?.trim() || '',
          ibanOrSwift: params.bankDetails.ibanOrSwift?.trim() || '',
          currency: params.bankDetails.currency?.trim() || 'USD',
        }
      : undefined,
    logoUrl: (params.logoUrl || '').trim(),
    brandPrimary: primary,
    brandSecondary: secondary,
    brandAccent: accent,
    planCode: params.planCode ?? 'pro',
    billingCycle: cycle === 'other' ? params.billingCycleOther!.trim() : cycle,
    billingCycleOther: cycle === 'other' ? params.billingCycleOther?.trim() : undefined,
    status: 'pending_review',
    emailVerified: false,
    emailVerificationHook: 'queued',
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  return {
    ok: true,
    request,
    audit: createAuditEntry({
      tenantId: 'platform_master',
      actorRole: 'super_admin',
      action: 'onboarding.requested',
      resourceType: 'vendor_onboarding_request',
      resourceId: request.id,
      outcome: 'allowed',
      reason: `Queued pending_review onboarding request for '${request.orgName}' (${request.slug}.${ROOT_DOMAIN}).`,
    }),
  };
}

/**
 * Provisions a completely isolated, clean 5-portal workspace for an approved vendor.
 * Zero leftover WAC, WHO, or sibling-tenant names, facilities, rates, or records.
 */
export function provisionIdenticalVendorWorkspace(
  req: VendorOnboardingRequest,
  rootDomain: string = ROOT_DOMAIN,
  nowIso: string = new Date().toISOString(),
): {
  workspace: TenantWorkspaceData;
  tenantRecord: ProvisionedTenant;
} {
  const subdomain = `${req.slug}.${rootDomain}`;
  const dbName = deriveTenantDbName(req.slug);
  const tenantId = `tenant-${req.slug}`;
  const prefixToken = req.slug.replace(/[^a-z0-9]/gi, '').slice(0, 4).toUpperCase() || 'VND';

  const bankDetails: BankDetails = {
    bankName: req.bankDetails?.bankName || '',
    accountName: req.bankDetails?.accountName || req.orgName,
    accountNumber: req.bankDetails?.accountNumber || '',
    ibanOrSwift: req.bankDetails?.ibanOrSwift || '',
    currency: req.bankDetails?.currency || 'USD',
  };

  const tenantRecord: ProvisionedTenant = {
    slug: req.slug,
    orgName: req.orgName,
    subdomain,
    dbName,
    planCode: req.planCode,
    billingCycle: req.billingCycle,
    subscriptionStatus: 'active',
    brandPrimary: req.brandPrimary,
    brandSecondary: req.brandSecondary,
    brandAccent: req.brandAccent,
    adminEmail: req.adminEmail,
    ltaRatesSeeded: 0,
  };

  const workspace: TenantWorkspaceData = {
    info: {
      isPlatformRoot: false,
      tenantId,
      slug: req.slug,
      subdomain,
      orgName: req.orgName,
      logoUrl: req.logoUrl,
      faviconUrl: req.logoUrl,
      colors: {
        primary: req.brandPrimary,
        secondary: req.brandSecondary,
        accent: req.brandAccent,
      },
      subscriptionStatus: 'active',
      planCode: req.planCode,
    },
    branding: {
      displayName: req.orgName,
      logoUrl: req.logoUrl,
      faviconUrl: req.logoUrl,
      primaryColor: req.brandPrimary,
      secondaryColor: req.brandSecondary,
      accentColor: req.brandAccent,
      darkModeDefault: true,
      invoicePrefixClient: `INV-${prefixToken}-CL-`,
      invoicePrefixSub: `INV-${prefixToken}-SUB-`,
      taxId: req.taxId,
      bankDetails,
      footerText: `${req.orgName} · Isolated 5-Portal Operations Workspace (${subdomain})`,
      supportEmail: req.adminEmail,
      supportPhone: '',
    },
    clients: [],
    contracts: [],
    subcontractors: [],
    facilities: [],
    subcontractorRates: [],
    deliveries: [],
    clientInvoices: [],
    subcontractorInvoices: [],
    payments: [],
    platformPayments: [],
    users: [
      {
        id: `usr-${req.slug}-admin`,
        email: req.adminEmail,
        fullName: req.adminFullName,
        role: 'vendor_admin',
        orgName: req.orgName,
        vendorId: tenantId,
        isActive: true,
        createdAt: nowIso,
      },
    ],
    waterSources: [],
    waterQualityTests: [],
    fleetTankers: [],
    monthlyPlans: [],
    dispatchTrips: [],
    capaIncidents: [],
    bankAccounts: bankDetails.accountNumber
      ? [
          {
            id: `bank-${req.slug}-primary`,
            tenantId,
            ownerType: 'vendor',
            ownerId: tenantId,
            bankName: bankDetails.bankName,
            accountName: bankDetails.accountName,
            accountNumber: bankDetails.accountNumber,
            ibanOrSwift: bankDetails.ibanOrSwift || undefined,
            currency: bankDetails.currency || 'USD',
            isPrimary: true,
            isActive: true,
            createdAt: nowIso,
          },
        ]
      : [],
    settlementLedger: [],
    portalInvites: [],
    accessAuditLogs: [
      createAuditEntry({
        tenantId,
        actorRole: 'super_admin',
        action: 'onboarding.provisioned',
        resourceType: 'tenant',
        resourceId: req.slug,
        outcome: 'allowed',
        reason: `Provisioned isolated 5-portal workspace (${dbName}) bound to ${subdomain}.`,
      }),
    ],
  };

  return { workspace, tenantRecord };
}

export function reviewVendorOnboardingRequest(params: {
  request: VendorOnboardingRequest;
  decision: 'approve' | 'reject' | 'suspend';
  reviewer: string;
  reason?: string;
  rootDomain?: string;
  nowIso?: string;
}): {
  updated: VendorOnboardingRequest;
  audits: AccessAuditLog[];
  provisioned?: { workspace: TenantWorkspaceData; tenantRecord: ProvisionedTenant };
} {
  const nowIso = params.nowIso ?? new Date().toISOString();
  const rootDomain = params.rootDomain ?? ROOT_DOMAIN;
  const req = params.request;

  if (params.decision === 'reject') {
    const reason = params.reason?.trim() || 'Rejected by platform operator.';
    return {
      updated: {
        ...req,
        status: 'rejected',
        rejectionReason: reason,
        reviewedBy: params.reviewer,
        reviewedAt: nowIso,
        updatedAt: nowIso,
      },
      audits: [
        createAuditEntry({
          tenantId: 'platform_master',
          actorRole: 'super_admin',
          action: 'onboarding.rejected',
          resourceType: 'vendor_onboarding_request',
          resourceId: req.id,
          outcome: 'allowed',
          reason,
        }),
      ],
    };
  }

  if (params.decision === 'suspend') {
    const reason = params.reason?.trim() || 'Suspended by platform operator.';
    return {
      updated: {
        ...req,
        status: 'suspended',
        rejectionReason: reason,
        reviewedBy: params.reviewer,
        reviewedAt: nowIso,
        updatedAt: nowIso,
      },
      audits: [
        createAuditEntry({
          tenantId: 'platform_master',
          actorRole: 'super_admin',
          action: 'onboarding.suspended',
          resourceType: 'vendor_onboarding_request',
          resourceId: req.id,
          outcome: 'allowed',
          reason,
        }),
      ],
    };
  }

  const provisioned = provisionIdenticalVendorWorkspace(req, rootDomain, nowIso);
  const updated: VendorOnboardingRequest = {
    ...req,
    status: 'provisioned',
    provisionedDbName: provisioned.tenantRecord.dbName,
    provisionedSubdomain: provisioned.tenantRecord.subdomain,
    rejectionReason: undefined,
    reviewedBy: params.reviewer,
    reviewedAt: nowIso,
    updatedAt: nowIso,
  };

  return {
    updated,
    provisioned,
    audits: [
      createAuditEntry({
        tenantId: 'platform_master',
        actorRole: 'super_admin',
        action: 'onboarding.approved',
        resourceType: 'vendor_onboarding_request',
        resourceId: req.id,
        outcome: 'allowed',
        reason: `Approved vendor onboarding for '${req.orgName}'.`,
      }),
      createAuditEntry({
        tenantId: 'platform_master',
        actorRole: 'super_admin',
        action: 'onboarding.provisioned',
        resourceType: 'tenant',
        resourceId: req.slug,
        outcome: 'allowed',
        reason: `Provisioned isolated DB '${provisioned.tenantRecord.dbName}' on '${provisioned.tenantRecord.subdomain}'.`,
      }),
    ],
  };
}

/** Fail-closed guard: unapproved, rejected, or suspended vendors cannot sign in or claim a host. */
export function canVendorSignIn(
  slug: string,
  requests: VendorOnboardingRequest[],
  tenants: ProvisionedTenant[],
): { allowed: boolean; reason?: string } {
  const clean = (slug || '').trim().toLowerCase();
  const req = requests.find((r) => r.slug === clean);
  if (req && req.status !== 'provisioned') {
    return {
      allowed: false,
      reason: `Vendor '${clean}' is '${req.status}' and cannot sign in or claim a subdomain until approved and provisioned.`,
    };
  }
  const tenant = tenants.find((t) => t.slug === clean);
  if (tenant && tenant.subscriptionStatus === 'suspended') {
    return {
      allowed: false,
      reason: `Vendor workspace '${clean}' is suspended.`,
    };
  }
  if (!tenant && !req) {
    return {
      allowed: false,
      reason: `Vendor workspace '${clean}' does not exist or has not been provisioned.`,
    };
  }
  return { allowed: true };
}
