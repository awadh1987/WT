/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { Suspense, lazy, startTransition, useEffect, useMemo, useState } from 'react';
import {
  BarChart3,
  BookOpen,
  Building2,
  CalendarDays,
  CalendarRange,
  ClipboardList,
  CreditCard,
  Droplets,
  FileSpreadsheet,
  FileText,
  FolderLock,
  Layers,
  LayoutDashboard,
  LogOut,
  Mail,
  Megaphone,
  Menu,
  MessageSquare,
  Palette,
  Plus,
  Receipt,
  Search,
  Settings,
  Shield,
  ShieldCheck,
  Table2,
  Truck,
  Upload,
  UserCircle2,
  X,
} from 'lucide-react';
import { AccountingHub } from './components/AccountingHub';
import { AdminBillingPage, AdminBrandingSettings } from './components/AdminBrandingAndBilling';
import { BeneficiaryPortal } from './components/BeneficiaryPortal';
import { BillingGateBanner } from './components/BillingGateBanner';
import { ClientPortal } from './components/ClientPortal';
import { DataControlPanel } from './components/DataControlPanel';
import { DeliveryMatrix365 } from './components/DeliveryMatrix365';
import { EvidenceVaultPanel } from './components/EvidenceVaultPanel';
import type { PaymentSubmitPayload } from './components/PaymentModal';
import { SettingsControlPanel } from './components/SettingsControlPanel';
import { BrandedSuspenseFallback } from './components/ui/BrandedProcessingOverlay';
import { WorkspaceErrorBoundary } from './components/ui/WorkspaceErrorBoundary';
import { useProcessingFeedback } from './context/ProcessingFeedbackContext';
import { clearAllFormDrafts } from './utils/draftQueue';
import { ExcelRoundTripModal } from './components/ExcelRoundTripModal';
import { ExecutiveDashboard } from './components/ExecutiveDashboard';
import { FacilitiesAndRates } from './components/FacilitiesAndRates';
import { InvoicingModule } from './components/InvoicingModule';
import {
  AcceptInviteFormSubmission,
  HostPreviewKey,
  LandingPage,
  PartnerSelfRegisterSubmission,
} from './components/LandingPage';
import { PortalAccountPanel } from './components/PortalAccountPanel';
import { LanguageSwitcher } from './components/LanguageSwitcher';
import { OperationalFormsHub } from './components/OperationalFormsHub';
import { PeriodicReports } from './components/PeriodicReports';
import { SubcontractorPortal } from './components/SubcontractorPortal';
import {
  BeneficiaryHfCrudPayload,
  ClientCrudPayload,
  SubcontractorCrudPayload,
  VendorControlPlane,
  WaterSourceCrudPayload,
} from './components/VendorControlPlane';

// Code-split platform Super Admin Control Plane so tenant hosts never download
// or bundle operator, provisioner, or schema explorer code.
const SuperAdminConsole = lazy(() =>
  import('./components/SuperAdminConsole').then((m) => ({ default: m.SuperAdminConsole })),
);
import { VendorRegistrationModal } from './components/VendorRegistrationModal';
import { CommandPalette, CommandPaletteAction } from './components/CommandPalette';
import { OfflineQueueBanner } from './components/OfflineQueueBanner';
import { ProfileSecurityDrawer } from './components/ProfileSecurityDrawer';
import { ScopedChatHub } from './components/ScopedChatHub';
import { CommsAndWebhooksHub } from './components/CommsAndWebhooksHub';
import { PortalGuidanceBar } from './components/PortalGuidanceBar';
import { WaterSourcePortal } from './components/WaterSourcePortal';
import { WaybillTripLog } from './components/WaybillTripLog';
import { WorkbookWorkspace } from './components/WorkbookWorkspace';
import { YearCalendar } from './components/YearCalendar';
import {
  ChatThread,
  DEFAULT_ESCALATION_RULES,
  EscalationRule,
  ExternalShareLink,
  OutboundCommsLog,
  WebhookDeliveryLog,
  WebhookSubscription,
  createSeedChatThreads,
} from './utils/commsAndChat';
import { MediaAsset, createVendorSeedMedia } from './utils/mediaAndSlides';
import {
  UserThemePreference,
  applyEffectiveThemeTokens,
  loadUserThemePreference,
  resolveEffectiveTheme,
  saveUserThemePreference,
} from './utils/themeSystem';
import {
  UserProfileRecord,
  loadLocalUserProfile,
  saveLocalUserProfile,
} from './utils/userProfileAndAuth';
import {
  INITIAL_TENANTS,
  ProvisionedTenant,
} from './data/phase1Schema';
import { createCleanProductionDatasets, createInitialTenantDatasets } from './data/seedTenants';
import {
  SESSION_EXPIRED_EVENT,
  createIdempotencyKey,
  emitSessionExpired,
  formatApiError,
} from './hooks/useAsyncLock';
import { applyBrandingObject, applyWhiteLabelTheme, fetchPublicTenantInfo } from './services/tenantTheme';
import {
  AuthenticatedSession,
  acceptInviteOnBackend,
  changePasswordOnBackend,
  confirmResetPasswordOnBackend,
  fetchCurrentSession,
  fetchRegisterMfaPreviewOnBackend,
  inspectInviteOnBackend,
  isStrictAuthRequired,
  localizeAuthError,
  loginWithCredentials,
  logoutSession,
  mapBackendAuditLog,
  mapBackendInvite,
  mapBackendUser,
  redeemInviteOnBackend,
  registerPartnerOnBackend,
  requestForgotPasswordOnBackend,
} from './services/authService';
import { applyUpdatedUserToList } from './utils/userGovernance';
import { useI18n } from './i18n/I18nContext';
import {
  AccessAuditLog,
  DailyDelivery,
  DeliveryStatus,
  DispatchTrip,
  HealthFacility,
  InvoicePayment,
  MonthlyPlan,
  PaymentMethodCode,
  PortalRole,
  TankerF01Status,
  TenantBranding,
  TenantUser,
  TenantWorkspaceData,
  WaterQualityTest,
  WaterQualityTestType,
  WaterSource,
  WtsPortalRole,
} from './types/erp';
import {
  applyConfirmedPaymentToClientInvoice,
  applyConfirmedPaymentToSubInvoice,
  assertWriteAllowed,
  generateClientInvoiceFromDeliveries,
  generateSubcontractorInvoiceFromDeliveries,
  isWriteBlockedByBillingGate,
  validatePaymentInput,
} from './utils/erpLogic';
import {
  ParsedBeneficiaryReceipt,
  WorkbookAdapterProfile,
} from './utils/excelAdapters';
import { ParsedBudgetLineRow } from './utils/excelWorkbook';
import { LTA_RATES_28 } from './data/phase1Schema';
import {
  ChlorineProductKey,
  WTS_PORTAL_ROLES,
  canProvisionPortalRole,
  checkSourceApprovalGate,
  checkTankerReadinessGate,
  checkWaterQualityTestBounds,
  createAuditEntry,
  evaluateBeneficiaryReceipt,
  normalizeWtsRole,
} from './utils/wtsFivePortal';
import { CreateInviteFormPayload } from './components/PortalInvitesManager';
import {
  InvitePortalRole,
  PortalInviteLink,
} from './types/erp';
import {
  HostParseOptions,
  acceptPortalInvite,
  createPortalInvite,
  getConfiguredRootDomain,
  isPreviewModeAllowed,
  isWalkthroughEnabled,
  parseInviteRouteFromLocation,
  parsePreviewHostList,
  parseWtsHost,
  redeemPortalInvite,
  resendPortalInvite,
  revokePortalInvite,
} from './utils/portalInvites';
import { projectWorkspaceForScopedTools } from './utils/operationalTools';
import {
  CreateOnboardingParams,
  VendorOnboardingRequest,
  canVendorSignIn,
  createVendorOnboardingRequest,
} from './utils/vendorOnboarding';
import {
  WorkspaceSyncDomain,
  notifyWorkspaceMutated,
  subscribeWorkspaceSync,
} from './utils/workspaceSync';

type PortalTab =
  | 'control-plane'
  | 'workbook'
  | 'source-home'
  | 'subcontractor-home'
  | 'client-home'
  | 'beneficiary-home'
  | 'dashboard'
  | 'sub-rate-card'
  | 'matrix'
  | 'periodic-reports'
  | 'waybill-log'
  | 'year-calendar'
  | 'facilities'
  | 'data-control'
  | 'evidence-vault'
  | 'settings'
  | 'client-invoices'
  | 'sub-invoices'
  | 'accounting-gl'
  | 'branding'
  | 'billing'
  | 'forms'
  | 'chat'
  | 'comms'
  | 'account';

interface NavItem {
  id: PortalTab;
  label: string;
  group: 'portal' | 'tools' | 'governance';
  icon: typeof LayoutDashboard;
  roles: WtsPortalRole[];
}

const PORTAL_NAV_ITEMS: NavItem[] = [
  {
    id: 'control-plane',
    label: 'Control Plane (5-Portal)',
    group: 'portal',
    icon: Layers,
    roles: ['vendor_admin'],
  },
  {
    id: 'workbook',
    label: 'Workbook Core',
    group: 'tools',
    icon: FileSpreadsheet,
    roles: [
      'vendor_admin',
      'client_portal',
      'subcontractor_portal',
      'beneficiary_portal',
      'water_source_portal',
    ],
  },
  {
    id: 'source-home',
    label: 'Water Source Portal',
    group: 'portal',
    icon: Droplets,
    roles: ['water_source_portal'],
  },
  {
    id: 'subcontractor-home',
    label: 'Subcontractor Fleet',
    group: 'portal',
    icon: Truck,
    roles: ['subcontractor_portal'],
  },
  {
    id: 'client-home',
    label: 'Client Portal',
    group: 'portal',
    icon: Building2,
    roles: ['client_portal'],
  },
  {
    id: 'beneficiary-home',
    label: 'Beneficiary Receipt',
    group: 'portal',
    icon: ShieldCheck,
    roles: ['beneficiary_portal'],
  },
  // 6 Restored Operational Tools (strictly role-filtered & DTO-projected)
  {
    id: 'dashboard',
    label: 'Executive Dashboard',
    group: 'tools',
    icon: LayoutDashboard,
    roles: ['vendor_admin', 'client_portal', 'subcontractor_portal'],
  },
  {
    id: 'sub-rate-card',
    label: 'Subcontractor Rate Card',
    group: 'tools',
    icon: Table2,
    roles: ['vendor_admin'],
  },
  {
    id: 'matrix',
    label: 'Daily Delivery Log',
    group: 'tools',
    icon: CalendarDays,
    roles: ['vendor_admin', 'client_portal', 'subcontractor_portal'],
  },
  {
    id: 'periodic-reports',
    label: 'Periodic Reports',
    group: 'tools',
    icon: BarChart3,
    roles: WTS_PORTAL_ROLES,
  },
  {
    id: 'waybill-log',
    label: 'Waybill & Trip Log',
    group: 'tools',
    icon: ClipboardList,
    roles: WTS_PORTAL_ROLES,
  },
  {
    id: 'year-calendar',
    label: 'Year Calendar',
    group: 'tools',
    icon: CalendarRange,
    roles: WTS_PORTAL_ROLES,
  },
  // Forms, Finance & Governance
  {
    id: 'data-control',
    label: 'Item & Qty Data Control',
    group: 'governance',
    icon: Shield,
    roles: ['vendor_admin'],
  },
  {
    id: 'facilities',
    label: 'Facilities & Rate Cards',
    group: 'governance',
    icon: Building2,
    roles: ['vendor_admin', 'client_portal'],
  },
  {
    id: 'client-invoices',
    label: 'Client Invoices',
    group: 'governance',
    icon: Receipt,
    roles: ['vendor_admin'],
  },
  {
    id: 'sub-invoices',
    label: 'Payment Certificates',
    group: 'governance',
    icon: FileSpreadsheet,
    roles: ['vendor_admin'],
  },
  {
    id: 'accounting-gl',
    label: 'General Ledger & IFRS',
    group: 'governance',
    icon: BookOpen,
    roles: ['vendor_admin'],
  },
  {
    id: 'forms',
    label: 'Forms (F-01 to F-09)',
    group: 'governance',
    icon: FileText,
    roles: WTS_PORTAL_ROLES,
  },
  {
    id: 'evidence-vault',
    label: 'Evidence & Document Vault',
    group: 'governance',
    icon: FolderLock,
    roles: WTS_PORTAL_ROLES,
  },
  {
    id: 'chat',
    label: 'Scoped Chat & Evidence',
    group: 'governance',
    icon: MessageSquare,
    roles: WTS_PORTAL_ROLES,
  },
  {
    id: 'comms',
    label: 'Comms & Webhooks',
    group: 'governance',
    icon: Mail,
    roles: ['vendor_admin'],
  },
  {
    id: 'branding',
    label: 'White-Label Branding',
    group: 'governance',
    icon: Palette,
    roles: ['vendor_admin'],
  },
  {
    id: 'billing',
    label: 'Billing & Subscription',
    group: 'governance',
    icon: CreditCard,
    roles: ['vendor_admin'],
  },
  {
    id: 'settings',
    label: 'Workspace Settings',
    group: 'governance',
    icon: Settings,
    roles: WTS_PORTAL_ROLES,
  },
  {
    id: 'account',
    label: 'My Account & Security',
    group: 'governance',
    icon: UserCircle2,
    roles: WTS_PORTAL_ROLES,
  },
];

function defaultTabForRole(role: WtsPortalRole): PortalTab {
  if (role === 'water_source_portal') return 'source-home';
  if (role === 'subcontractor_portal') return 'subcontractor-home';
  if (role === 'client_portal') return 'client-home';
  if (role === 'beneficiary_portal') return 'beneficiary-home';
  return 'control-plane';
}

function toLegacyRole(role: WtsPortalRole): PortalRole {
  if (role === 'client_portal') return 'client_who';
  if (role === 'subcontractor_portal') return 'subcontractor';
  return 'wac_admin';
}

const CONFIGURED_ROOT_DOMAIN = getConfiguredRootDomain({
  VITE_ROOT_DOMAIN: import.meta.env.VITE_ROOT_DOMAIN,
});

const CONFIGURED_PREVIEW_HOSTS = parsePreviewHostList(import.meta.env.VITE_ALLOWED_PREVIEW_HOSTS);

function getHostParseOptions(hostname?: string): HostParseOptions {
  return {
    appEnv: import.meta.env.VITE_APP_ENV,
    allowedPreviewHosts: CONFIGURED_PREVIEW_HOSTS,
    allowPreviewHosts: isPreviewModeAllowed({
      DEV: import.meta.env.DEV,
      VITE_APP_ENV: import.meta.env.VITE_APP_ENV,
      VITE_ALLOW_PREVIEW_HOSTS: import.meta.env.VITE_ALLOW_PREVIEW_HOSTS,
      VITE_ALLOWED_PREVIEW_HOSTS: import.meta.env.VITE_ALLOWED_PREVIEW_HOSTS,
      hostname,
    }),
  };
}

const SHOW_WALKTHROUGH = isWalkthroughEnabled({
  DEV: import.meta.env.DEV,
  VITE_ENABLE_PORTAL_WALKTHROUGH: import.meta.env.VITE_ENABLE_PORTAL_WALKTHROUGH,
});

const INITIAL_STRICT_AUTH = isStrictAuthRequired({
  DEV: import.meta.env.DEV,
  VITE_APP_ENV: import.meta.env.VITE_APP_ENV,
  VITE_ALLOW_PREVIEW_HOSTS: import.meta.env.VITE_ALLOW_PREVIEW_HOSTS,
  VITE_ALLOWED_PREVIEW_HOSTS: import.meta.env.VITE_ALLOWED_PREVIEW_HOSTS,
  hostname: typeof window === 'undefined' ? '' : window.location.hostname,
});

function detectInitialHostKey(): HostPreviewKey {
  if (typeof window === 'undefined') return 'root';
  const allowPreview = isPreviewModeAllowed({
    DEV: import.meta.env.DEV,
    VITE_APP_ENV: import.meta.env.VITE_APP_ENV,
    VITE_ALLOW_PREVIEW_HOSTS: import.meta.env.VITE_ALLOW_PREVIEW_HOSTS,
    VITE_ALLOWED_PREVIEW_HOSTS: import.meta.env.VITE_ALLOWED_PREVIEW_HOSTS,
    hostname: window.location.hostname,
  });
  if (allowPreview) {
    const params = new URLSearchParams(window.location.search);
    const queryHost = params.get('host');
    if (queryHost) {
      return queryHost.trim().toLowerCase();
    }
  }
  const parsed = parseWtsHost(
    window.location.hostname,
    CONFIGURED_ROOT_DOMAIN,
    getHostParseOptions(window.location.hostname),
  );
  if (parsed.isRoot) return 'root';
  if (parsed.tenantSlug) return parsed.tenantSlug;
  return 'root';
}

function detectInitialRole(): WtsPortalRole | null {
  if (typeof window === 'undefined') return null;
  // Never allow query-string auto-login in production or when strict auth is enabled
  if (INITIAL_STRICT_AUTH || !SHOW_WALKTHROUGH) {
    return null;
  }
  const params = new URLSearchParams(window.location.search);
  if (params.get('autostart') === '1') {
    const requested = normalizeWtsRole(params.get('role'));
    if (requested) {
      return requested;
    }
    return 'vendor_admin';
  }
  return null;
}

const ROLE_META: Record<
  WtsPortalRole,
  { label: string; shortLabel: string; icon: typeof Shield }
> = {
  vendor_admin: { label: 'Vendor Control Plane', shortLabel: 'Admin', icon: Shield },
  water_source_portal: { label: 'Water Sources Portal', shortLabel: 'Source', icon: Droplets },
  subcontractor_portal: { label: 'Subcontractor Portal', shortLabel: 'Sub', icon: Truck },
  client_portal: { label: 'Client Portal', shortLabel: 'Client', icon: Building2 },
  beneficiary_portal: { label: 'Beneficiary Portal', shortLabel: 'Site', icon: ShieldCheck },
};

const SEED_DEMO_DATA_ENABLED =
  String(
    (import.meta as unknown as { env?: Record<string, string | undefined> }).env
      ?.VITE_SEED_DEMO_DATA ?? '',
  )
    .trim()
    .toLowerCase() === 'true';

export default function App() {
  const { t, dir, locale, setLocale } = useI18n();
  const { runWithFeedback, setBrandContext } = useProcessingFeedback();
  const [datasets, setDatasets] = useState<Record<string, TenantWorkspaceData>>(() =>
    INITIAL_STRICT_AUTH && !SEED_DEMO_DATA_ENABLED
      ? createCleanProductionDatasets(CONFIGURED_ROOT_DOMAIN)
      : createInitialTenantDatasets(),
  );
  const [hostKey, setHostKey] = useState<HostPreviewKey>(() => detectInitialHostKey());
  const [authSession, setAuthSession] = useState<AuthenticatedSession | null>(null);
  const [authChecking, setAuthChecking] = useState<boolean>(
    () => INITIAL_STRICT_AUTH && detectInitialHostKey() !== 'root',
  );
  const [activeRole, setActiveRole] = useState<WtsPortalRole | null>(() => detectInitialRole());
  const [activeTab, setActiveTab] = useState<PortalTab>(() => {
    const initial = detectInitialRole();
    if (!initial) return 'control-plane';
    if (typeof window !== 'undefined') {
      const tabParam = new URLSearchParams(window.location.search).get('tab') as PortalTab | null;
      if (
        tabParam &&
        PORTAL_NAV_ITEMS.some((item) => item.id === tabParam && item.roles.includes(initial))
      ) {
        return tabParam;
      }
    }
    return defaultTabForRole(initial);
  });
  const [selectedClientId, setSelectedClientId] = useState<string>('all');
  const [selectedSubcontractorId, setSelectedSubcontractorId] = useState<string>('all');

  // Guard against stale Client/Subcontractor filter IDs hiding live workspace data
  const activeTenantForFilterGuard = hostKey !== 'root' ? datasets[hostKey] : undefined;
  useEffect(() => {
    if (!activeTenantForFilterGuard) return;
    if (
      selectedClientId !== 'all' &&
      !activeTenantForFilterGuard.clients.some((c) => c.clientId === selectedClientId)
    ) {
      setSelectedClientId('all');
    }
    if (
      selectedSubcontractorId !== 'all' &&
      !activeTenantForFilterGuard.subcontractors.some(
        (s) => s.subcontractorId === selectedSubcontractorId,
      )
    ) {
      setSelectedSubcontractorId('all');
    }
  }, [activeTenantForFilterGuard, selectedClientId, selectedSubcontractorId]);
  const [selectedSourceId, setSelectedSourceId] = useState<string>('');
  const [selectedBeneficiaryId, setSelectedBeneficiaryId] = useState<number>(0);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [hydrationTick, setHydrationTick] = useState(0);
  const [excelModalOpen, setExcelModalOpen] = useState(() => {
    if (typeof window === 'undefined' || INITIAL_STRICT_AUTH) return false;
    const p = new URLSearchParams(window.location.search);
    return p.get('excel') === '1' || Boolean(p.get('adapter'));
  });
  const [excelEntityHint, setExcelEntityHint] = useState<string | undefined>(undefined);
  const [quickAddOpen, setQuickAddOpen] = useState(false);
  const openImportHub = (hint?: string) => {
    setExcelEntityHint(hint);
    setExcelModalOpen(true);
    setQuickAddOpen(false);
  };
  const [excelInitialProfile, setExcelInitialProfile] = useState<WorkbookAdapterProfile>(() => {
    if (typeof window === 'undefined') return 'generic_wts';
    const raw = new URLSearchParams(window.location.search).get('adapter');
    if (
      raw === 'client_budget_v9_2' ||
      raw === 'subcontractor_template_v1_2' ||
      raw === 'beneficiary_portal'
    ) {
      return raw;
    }
    return 'generic_wts';
  });
  const [gateAlert, setGateAlert] = useState<string | null>(null);
  const [inviteError, setInviteError] = useState<string | null>(null);
  const [pendingInviteRoute, setPendingInviteRoute] = useState<{
    portalRole?: InvitePortalRole;
    token: string;
  } | null>(null);
  const [pendingResetToken, setPendingResetToken] = useState<string | null>(null);
  const [forcePwCurrent, setForcePwCurrent] = useState('');
  const [forcePwNew, setForcePwNew] = useState('');
  const [forcePwConfirm, setForcePwConfirm] = useState('');
  const [forcePwError, setForcePwError] = useState<string | null>(null);
  const [forcePwSubmitting, setForcePwSubmitting] = useState(false);
  const [activeInviteLabel, setActiveInviteLabel] = useState<string | null>(null);
  const [logoError, setLogoError] = useState(false);
  const [provisionedTenants] = useState<ProvisionedTenant[]>(
    () => INITIAL_TENANTS,
  );
  const [onboardingRequests, setOnboardingRequests] = useState<VendorOnboardingRequest[]>([]);
  const [registrationModalOpen, setRegistrationModalOpen] = useState(false);
  const [registrationModalTab, setRegistrationModalTab] = useState<'login' | 'register'>('login');
  const [tenantAnnouncements, setTenantAnnouncements] = useState<
    Array<{
      id: string;
      title: string;
      message: string;
      severity: 'info' | 'warning' | 'maintenance';
      dismissible: boolean;
    }>
  >([]);
  const [dismissedAnnouncementIds, setDismissedAnnouncementIds] = useState<string[]>(() => {
    try {
      const raw = typeof window !== 'undefined' ? window.localStorage.getItem('wts_dismissed_notices') : null;
      return raw ? (JSON.parse(raw) as string[]) : [];
    } catch {
      return [];
    }
  });
  const [profileDrawerOpen, setProfileDrawerOpen] = useState(false);
  const [profileDrawerTab, setProfileDrawerTab] = useState<'profile' | 'security' | 'theme'>('profile');
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const [vendorMediaBySlug, setVendorMediaBySlug] = useState<Record<string, MediaAsset[]>>({});
  const [chatThreadsBySlug, setChatThreadsBySlug] = useState<Record<string, ChatThread[]>>({});
  const [commsLogsBySlug, setCommsLogsBySlug] = useState<Record<string, OutboundCommsLog[]>>({});
  const [shareLinksBySlug, setShareLinksBySlug] = useState<Record<string, ExternalShareLink[]>>({});
  const [webhooksBySlug, setWebhooksBySlug] = useState<Record<string, WebhookSubscription[]>>({});
  const [webhookDeliveriesBySlug, setWebhookDeliveriesBySlug] = useState<
    Record<string, WebhookDeliveryLog[]>
  >({});
  const [escalationRulesBySlug, setEscalationRulesBySlug] = useState<
    Record<string, EscalationRule[]>
  >({});
  const [themePrefVersion, setThemePrefVersion] = useState(0);
  const [profileVersion, setProfileVersion] = useState(0);

  const isPreviewHostMode = useMemo(
    () =>
      isPreviewModeAllowed({
        DEV: import.meta.env.DEV,
        VITE_APP_ENV: import.meta.env.VITE_APP_ENV,
        VITE_ALLOW_PREVIEW_HOSTS: import.meta.env.VITE_ALLOW_PREVIEW_HOSTS,
        VITE_ALLOWED_PREVIEW_HOSTS: import.meta.env.VITE_ALLOWED_PREVIEW_HOSTS,
        hostname: typeof window === 'undefined' ? 'localhost' : window.location.hostname,
      }),
    [],
  );

  const parsedCurrentHost = useMemo(
    () =>
      typeof window === 'undefined'
        ? {
          valid: true,
          canonicalHost: 'localhost',
          isRoot: false,
          isLoopback: true,
          isPreviewHost: false,
          hostPolicy: 'loopback' as const,
          hostClass: 'preview' as const,
          tenantSlug: null,
          requiredRole: null,
        }
        : parseWtsHost(
          window.location.hostname,
          CONFIGURED_ROOT_DOMAIN,
          getHostParseOptions(window.location.hostname),
        ),
    [],
  );

  const activeTenant: TenantWorkspaceData | null =
    hostKey === 'root' ? null : datasets[hostKey] ?? null;

  const existingVendorSlugs = useMemo(
    () => [
      ...new Set([
        ...provisionedTenants.map((t) => t.slug.toLowerCase()),
        ...Object.keys(datasets).map((k) => k.toLowerCase()),
        ...onboardingRequests.map((r) => r.slug.toLowerCase()),
      ]),
    ],
    [provisionedTenants, datasets, onboardingRequests],
  );

  const availableHostKeys = useMemo(
    () => [
      { key: 'root', label: CONFIGURED_ROOT_DOMAIN },
      ...provisionedTenants
        .filter((t) => datasets[t.slug])
        .map((t) => ({ key: t.slug, label: t.subdomain })),
    ],
    [provisionedTenants, datasets],
  );

  // Record preview-host usage or blocked-host denial in accessAuditLogs without exposing secrets
  useEffect(() => {
    if (hostKey === 'root' || !activeTenant) return;
    if (parsedCurrentHost.isPreviewHost) {
      updateActiveTenant((cur) => ({
        ...cur,
        accessAuditLogs: [
          createAuditEntry({
            tenantId: cur.info.tenantId ?? cur.info.slug ?? hostKey,
            actorRole: 'vendor_admin',
            action: 'host.preview_allowed',
            resourceType: 'host_guard',
            resourceId: parsedCurrentHost.canonicalHost,
            outcome: 'allowed',
            reason: `Sandbox preview host allowed under policy '${parsedCurrentHost.hostPolicy}'.`,
          }),
          ...(cur.accessAuditLogs ?? []),
        ],
      }));
    } else if (!parsedCurrentHost.valid) {
      updateActiveTenant((cur) => ({
        ...cur,
        accessAuditLogs: [
          createAuditEntry({
            tenantId: cur.info.tenantId ?? cur.info.slug ?? hostKey,
            actorRole: 'vendor_admin',
            action: 'host.rejected',
            resourceType: 'host_guard',
            resourceId: parsedCurrentHost.canonicalHost || 'unknown',
            outcome: 'denied',
            reason: parsedCurrentHost.reason ?? 'Unapproved host blocked.',
          }),
          ...(cur.accessAuditLogs ?? []),
        ],
      }));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Dynamic White-Label Theme Engine: fetch GET /api/public/tenant-info (when backend active)
  // and inject CSS variables (--brand-primary, --brand-secondary, --brand-accent), document.title, & favicon.
  useEffect(() => {
    let cancelled = false;

    if (hostKey === 'root') {
      applyWhiteLabelTheme({
        orgName: 'Water Trucking ERP',
        primaryColor: '#1B54B2',
        secondaryColor: '#1E8FBC',
        accentColor: '#B88B00',
        faviconUrl: '',
        isPlatformRoot: true,
      });
      setBrandContext({
        brandName: 'WTS ERP',
        logoUrl: '/assets/wts_logo.png',
        primaryColor: '#1B54B2',
        accentColor: '#14B8A6',
      });
      return () => {
        cancelled = true;
      };
    }

    const localTenant = datasets[hostKey];
    if (localTenant) {
      applyBrandingObject(localTenant.branding);
      setBrandContext({
        brandName: localTenant.branding.displayName,
        logoUrl: localTenant.branding.logoUrl,
        primaryColor: localTenant.branding.primaryColor,
        accentColor: localTenant.branding.accentColor,
      });
      setLogoError(false);

      // Sync from FastAPI GET /api/public/tenant-info if reachable in full-stack mode
      fetchPublicTenantInfo(localTenant.info.subdomain).then((apiInfo) => {
        if (cancelled || !apiInfo || apiInfo.is_platform_root) return;
        const primary = apiInfo.colors?.primary || localTenant.branding.primaryColor;
        const secondary = apiInfo.colors?.secondary || localTenant.branding.secondaryColor;
        const accent = apiInfo.colors?.accent || localTenant.branding.accentColor;
        const orgName = apiInfo.org_name || apiInfo.brand_name || localTenant.branding.displayName;
        const logoUrl = apiInfo.logo_url || localTenant.branding.logoUrl;
        const faviconUrl = apiInfo.favicon_url || localTenant.branding.faviconUrl;

        applyWhiteLabelTheme({
          orgName,
          primaryColor: primary,
          secondaryColor: secondary,
          accentColor: accent,
          faviconUrl,
          isPlatformRoot: false,
        });
        setBrandContext({
          brandName: orgName,
          logoUrl,
          primaryColor: primary,
          accentColor: accent,
        });

        setDatasets((prev) => {
          const cur = prev[hostKey];
          if (!cur) return prev;
          return {
            ...prev,
            [hostKey]: {
              ...cur,
              info: {
                ...cur.info,
                orgName,
                logoUrl,
                faviconUrl,
                colors: { primary, secondary, accent },
                subscriptionStatus: apiInfo.subscription_status ?? cur.info.subscriptionStatus,
              },
              branding: {
                ...cur.branding,
                displayName: orgName,
                logoUrl,
                faviconUrl,
                primaryColor: primary,
                secondaryColor: secondary,
                accentColor: accent,
              },
            },
          };
        });
      });
    }

    return () => {
      cancelled = true;
    };
    // Intentionally sync on host switch or branding updates
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    hostKey,
    activeTenant?.branding.displayName,
    activeTenant?.branding.primaryColor,
    activeTenant?.branding.secondaryColor,
    activeTenant?.branding.accentColor,
    activeTenant?.branding.faviconUrl,
  ]);

  const visibleNavItems = useMemo(() => {
    if (!activeRole) return [];
    return PORTAL_NAV_ITEMS.filter((item) => item.roles.includes(activeRole));
  }, [activeRole]);

  // Enforce RBAC tab bounds if user switches role
  useEffect(() => {
    if (!activeRole) return;
    const allowed = PORTAL_NAV_ITEMS.some(
      (item) => item.id === activeTab && item.roles.includes(activeRole),
    );
    if (!allowed) {
      setActiveTab(defaultTabForRole(activeRole));
    }
  }, [activeRole, activeTab]);

  // Handle mid-session 401 cleanly without redirect loops
  useEffect(() => {
    const onExpired = (ev: Event) => {
      const detail = (ev as CustomEvent<{ scope?: string; reason?: string }>).detail;
      if (detail?.scope === 'tenant') {
        setAuthSession(null);
        setActiveRole(null);
        setInviteError(
          detail.reason || 'Your session expired. Please sign in again to continue.',
        );
      }
    };
    window.addEventListener(SESSION_EXPIRED_EVENT, onExpired);
    return () => window.removeEventListener(SESSION_EXPIRED_EVENT, onExpired);
  }, []);

  // Hydrate real tenant operational data from FastAPI in strict production mode
  useEffect(() => {
    if (!INITIAL_STRICT_AUTH || !authSession || hostKey === 'root') return;
    const session = authSession;
    let cancelled = false;

    async function hydrateFromBackend() {
      try {
        const opts: RequestInit = {
          credentials: 'include',
          headers: { Accept: 'application/json' },
          signal: AbortSignal.timeout(12000),
        };
        const isAdmin = session.role === 'vendor_admin';
        const isClient = session.role === 'client_portal';
        const isSub = session.role === 'subcontractor_portal';
        const isSource = session.role === 'water_source_portal';
        const canFetchUsersOrInvites = isAdmin || isClient || Boolean(session.isPartyAdmin);

        const facilitiesUrl = isAdmin
          ? '/api/admin/facilities'
          : isClient
            ? '/api/client/facilities'
            : isSub
              ? '/api/subcontractor/facilities'
              : null;
        const deliveriesUrl = isAdmin
          ? '/api/admin/deliveries'
          : isClient
            ? '/api/client/deliveries'
            : isSub
              ? '/api/subcontractor/deliveries'
              : null;
        const ltaUrl = null;
        const subRatesUrl = isAdmin
          ? '/api/admin/subcontractor-rates'
          : isSub
            ? '/api/subcontractor/rates'
            : null;
        const clientInvUrl = isAdmin ? '/api/admin/client-invoices' : isClient ? '/api/client/invoices' : null;
        const subInvUrl = isAdmin ? '/api/admin/subcontractor-invoices' : isSub ? '/api/subcontractor/invoices' : null;
        const paymentsUrl = isAdmin
          ? '/api/admin/payments'
          : isClient
            ? '/api/client/payments'
            : isSub
              ? '/api/subcontractor/payouts'
              : null;

        const [
          usersRes,
          billingRes,
          invitesRes,
          auditRes,
          sourcesRes,
          testsRes,
          tankersRes,
          tripsRes,
          capasRes,
          settlementsRes,
          facilitiesRes,
          deliveriesRes,
          ltaRes,
          subRatesRes,
          clientsRes,
          contractsRes,
          subsRes,
          clientInvRes,
          subInvRes,
          paymentsRes,
          myScopeRes,
        ] = await Promise.all([
          canFetchUsersOrInvites ? fetch('/api/users', opts).catch(() => null) : Promise.resolve(null),
          isAdmin ? fetch('/api/billing/status', opts).catch(() => null) : Promise.resolve(null),
          canFetchUsersOrInvites ? fetch('/api/invites', opts).catch(() => null) : Promise.resolve(null),
          isAdmin ? fetch('/api/audit-logs', opts).catch(() => null) : Promise.resolve(null),
          isAdmin || isClient || isSub || isSource ? fetch('/api/water-sources', opts).catch(() => null) : Promise.resolve(null),
          isAdmin || isClient || isSource ? fetch('/api/water-quality-tests', opts).catch(() => null) : Promise.resolve(null),
          isAdmin || isSub ? fetch('/api/fleet-tankers', opts).catch(() => null) : Promise.resolve(null),
          fetch('/api/dispatch-trips', opts).catch(() => null),
          isAdmin || isClient || isSub ? fetch('/api/capa-incidents', opts).catch(() => null) : Promise.resolve(null),
          isAdmin || isClient || isSub ? fetch('/api/settlement-ledger', opts).catch(() => null) : Promise.resolve(null),
          facilitiesUrl ? fetch(facilitiesUrl, opts).catch(() => null) : Promise.resolve(null),
          deliveriesUrl ? fetch(deliveriesUrl, opts).catch(() => null) : Promise.resolve(null),
          ltaUrl ? fetch(ltaUrl, opts).catch(() => null) : Promise.resolve(null),
          subRatesUrl ? fetch(subRatesUrl, opts).catch(() => null) : Promise.resolve(null),
          isAdmin ? fetch('/api/admin/clients', opts).catch(() => null) : Promise.resolve(null),
          isAdmin ? fetch('/api/admin/contracts', opts).catch(() => null) : Promise.resolve(null),
          isAdmin ? fetch('/api/admin/subcontractors', opts).catch(() => null) : Promise.resolve(null),
          clientInvUrl ? fetch(clientInvUrl, opts).catch(() => null) : Promise.resolve(null),
          subInvUrl ? fetch(subInvUrl, opts).catch(() => null) : Promise.resolve(null),
          paymentsUrl ? fetch(paymentsUrl, opts).catch(() => null) : Promise.resolve(null),
          !isAdmin ? fetch('/api/portal/my-scope', opts).catch(() => null) : Promise.resolve(null),
        ]);

        if (cancelled) return;
        if (usersRes && usersRes.status === 401) {
          emitSessionExpired({ scope: 'tenant' });
          return;
        }

        const safeJson = async <T,>(r: Response | null): Promise<T | null> =>
          r?.ok ? ((await r.json().catch(() => null)) as T | null) : null;

        const usersJson = await safeJson<{ users?: Array<Record<string, unknown>> }>(usersRes);
        const billingJson = await safeJson<Record<string, unknown>>(billingRes);
        const invitesJson = await safeJson<{ invites?: Array<Record<string, unknown>> }>(invitesRes);
        const auditJson = await safeJson<{ logs?: Array<Record<string, unknown>> }>(auditRes);
        const sourcesJson = await safeJson<{ water_sources?: Array<Record<string, unknown>> }>(sourcesRes);
        const testsJson = await safeJson<{ tests?: Array<Record<string, unknown>> }>(testsRes);
        const tankersJson = await safeJson<{ tankers?: Array<Record<string, unknown>> }>(tankersRes);
        const tripsJson = await safeJson<{ trips?: Array<Record<string, unknown>> }>(tripsRes);
        const capasJson = await safeJson<{ incidents?: Array<Record<string, unknown>> }>(capasRes);
        const settlementsJson = await safeJson<{ entries?: Array<Record<string, unknown>> }>(settlementsRes);
        const facilitiesJson = await safeJson<Array<Record<string, unknown>> | { facilities?: Array<Record<string, unknown>> }>(facilitiesRes);
        const deliveriesJson = await safeJson<Array<Record<string, unknown>> | { deliveries?: Array<Record<string, unknown>> }>(deliveriesRes);
        const ltaJson = await safeJson<Array<Record<string, unknown>> | { rates?: Array<Record<string, unknown>> }>(ltaRes);
        const subRatesJson = await safeJson<Array<Record<string, unknown>> | { rates?: Array<Record<string, unknown>> }>(subRatesRes);
        const clientsJson = await safeJson<Array<Record<string, unknown>> | { clients?: Array<Record<string, unknown>> }>(clientsRes);
        const contractsJson = await safeJson<Array<Record<string, unknown>> | { contracts?: Array<Record<string, unknown>> }>(contractsRes);
        const subsJson = await safeJson<Array<Record<string, unknown>> | { subcontractors?: Array<Record<string, unknown>> }>(subsRes);
        const clientInvJson = await safeJson<Array<Record<string, unknown>> | { invoices?: Array<Record<string, unknown>> }>(clientInvRes);
        const subInvJson = await safeJson<Array<Record<string, unknown>> | { invoices?: Array<Record<string, unknown>> }>(subInvRes);
        const paymentsJson = await safeJson<Array<Record<string, unknown>> | { payments?: Array<Record<string, unknown>> }>(paymentsRes);
        const myScopeJson = await safeJson<{
          client?: Record<string, unknown> | null;
          contracts?: Array<Record<string, unknown>>;
          subcontractor?: Record<string, unknown> | null;
          water_source?: Record<string, unknown> | null;
          facility?: Record<string, unknown> | null;
        }>(myScopeRes);

        if (cancelled) return;

        const facRowsRaw = Array.isArray(facilitiesJson) ? facilitiesJson : facilitiesJson?.facilities;
        const facRows =
          Array.isArray(facRowsRaw) && facRowsRaw.length > 0
            ? facRowsRaw
            : myScopeJson?.facility
              ? [myScopeJson.facility]
              : facRowsRaw;
        const delRows = Array.isArray(deliveriesJson) ? deliveriesJson : deliveriesJson?.deliveries;
        void ltaJson;
        const subRateRows = Array.isArray(subRatesJson) ? subRatesJson : subRatesJson?.rates;
        const clientRowsRaw = Array.isArray(clientsJson) ? clientsJson : clientsJson?.clients;
        const clientRows =
          Array.isArray(clientRowsRaw) && clientRowsRaw.length > 0
            ? clientRowsRaw
            : myScopeJson?.client
              ? [myScopeJson.client]
              : clientRowsRaw;
        const contractRowsRaw = Array.isArray(contractsJson) ? contractsJson : contractsJson?.contracts;
        const contractRows =
          Array.isArray(contractRowsRaw) && contractRowsRaw.length > 0
            ? contractRowsRaw
            : Array.isArray(myScopeJson?.contracts) && myScopeJson.contracts.length > 0
              ? myScopeJson.contracts
              : contractRowsRaw;
        const subRowsRaw = Array.isArray(subsJson) ? subsJson : subsJson?.subcontractors;
        const subRows =
          Array.isArray(subRowsRaw) && subRowsRaw.length > 0
            ? subRowsRaw
            : myScopeJson?.subcontractor
              ? [myScopeJson.subcontractor]
              : subRowsRaw;
        const scopedSources =
          sourcesJson?.water_sources && sourcesJson.water_sources.length > 0
            ? sourcesJson.water_sources
            : myScopeJson?.water_source
              ? [myScopeJson.water_source]
              : sourcesJson?.water_sources;
        const cInvRows = Array.isArray(clientInvJson) ? clientInvJson : clientInvJson?.invoices;
        const sInvRows = Array.isArray(subInvJson) ? subInvJson : subInvJson?.invoices;
        const payRows = Array.isArray(paymentsJson) ? paymentsJson : paymentsJson?.payments;

        updateActiveTenant((cur) => ({
          ...cur,
          info: {
            ...cur.info,
            subscriptionStatus:
              (billingJson?.subscription_status as TenantWorkspaceData['info']['subscriptionStatus']) ??
              cur.info.subscriptionStatus,
            gracePeriodEndsAt:
              (billingJson?.grace_period_ends_at as string | undefined) ?? cur.info.gracePeriodEndsAt,
            planCode:
              (billingJson?.plan_tier as TenantWorkspaceData['info']['planCode']) ?? cur.info.planCode,
          },
          clients: Array.isArray(clientRows) && clientRows.length > 0
            ? clientRows.map((c) => ({
              clientId: String(c.client_id ?? c.id ?? ''),
              tenantId: String(c.tenant_id ?? cur.info.tenantId ?? cur.info.slug ?? ''),
              clientCode: String(c.client_code ?? ''),
              clientName: String(c.client_name ?? c.name ?? ''),
              currency: String(c.currency ?? 'USD'),
              defaultFrcMinPpm: Number(c.default_frc_min_ppm ?? 0.2),
              defaultFrcMaxPpm: Number(c.default_frc_max_ppm ?? 0.5),
              status: (String(c.status ?? 'active') as 'active' | 'inactive' | 'archived'),
            }))
            : cur.clients,
          contracts: Array.isArray(contractRows) && contractRows.length > 0
            ? contractRows.map((c) => ({
              contractId: String(c.contract_id ?? c.id ?? ''),
              tenantId: String(c.tenant_id ?? cur.info.tenantId ?? cur.info.slug ?? ''),
              clientId: String(c.client_id ?? ''),
              contractRef: String(c.contract_ref ?? c.contract_code ?? ''),
              contractName: String(c.contract_name ?? c.title ?? c.contract_code ?? ''),
              currency: String(c.currency ?? 'USD'),
              annualBudgetCapUsd: Number(c.annual_budget_cap_usd ?? c.budget_cap_usd ?? 0),
              startDate: String(c.start_date ?? ''),
              validUntil: String(c.valid_until ?? c.end_date ?? ''),
              isLocked: Boolean(c.is_locked ?? false),
              status: (String(c.status ?? 'active') as TenantWorkspaceData['contracts'][number]['status']),
            }))
            : cur.contracts,
          subcontractors: Array.isArray(subRows) && subRows.length > 0
            ? subRows.map((s) => ({
              subcontractorId: String(s.subcontractor_id ?? s.id ?? ''),
              tenantId: String(s.tenant_id ?? cur.info.tenantId ?? cur.info.slug ?? ''),
              vendorCode: String(s.vendor_code ?? ''),
              vendorName: String(s.vendor_name ?? s.name ?? ''),
              contactPerson: String(s.contact_person ?? s.vendor_name ?? ''),
              phone: String(s.phone ?? s.contact_phone ?? ''),
              bankDetails: {
                bankName: String(s.bank_name ?? 'Local Bank'),
                accountName: String(s.vendor_name ?? s.name ?? ''),
                accountNumber: String(s.bank_account_ref ?? ''),
                ibanOrSwift: '',
                currency: 'USD',
              },
              taxId: String(s.tax_id ?? ''),
              status: (String(s.status ?? 'active') as 'active' | 'inactive' | 'suspended'),
            }))
            : cur.subcontractors,
          facilities: Array.isArray(facRows)
            ? facRows.map((f) => ({
              id: Number(f.id ?? 0),
              facilityCode: f.facility_code ? String(f.facility_code) : undefined,
              name: String(f.name ?? ''),
              hubFo: String(f.hub_fo ?? ''),
              hubFoOther: f.hub_fo_other ? String(f.hub_fo_other) : undefined,
              destination: String(f.destination ?? ''),
              clientId: f.client_id ? String(f.client_id) : undefined,
              contractId: f.contract_id ? String(f.contract_id) : undefined,
              ltaRateId: Number(f.lta_rate_id ?? 1),
              monthlyLiters: Number(f.monthly_liters ?? 0),
              durationMonths: Number(f.duration_months ?? 1),
              kmAsphalt: Number(f.km_asphalt ?? 0),
              kmNonAsphalt: Number(f.km_non_asphalt ?? 0),
              kmPumpy: Number(f.km_pumpy ?? 0),
              roadTypeOther: f.road_type_other ? String(f.road_type_other) : undefined,
              unitRateUsdM3:
                f.lta_unit_rate_m3 !== undefined && f.lta_unit_rate_m3 !== null
                  ? Number(f.lta_unit_rate_m3)
                  : f.total_unit_rate_usd_m3 !== undefined && f.total_unit_rate_usd_m3 !== null
                    ? Number(f.total_unit_rate_usd_m3)
                    : f.client_unit_rate_usd !== undefined && f.client_unit_rate_usd !== null
                      ? Number(f.client_unit_rate_usd)
                      : f.cost_rate_usd !== undefined && f.cost_rate_usd !== null
                        ? Number(f.cost_rate_usd)
                        : undefined,
              isActive: Boolean(f.is_active ?? true),
              deletedAt: f.deleted_at ? String(f.deleted_at) : null,
            }))
            : cur.facilities,
          subcontractorRates: Array.isArray(subRateRows)
            ? subRateRows.map((sr) => ({
              id: Number(sr.id ?? 0),
              subcontractorId: String(sr.subcontractor_id ?? ''),
              subcontractorName: String(sr.subcontractor_name ?? sr.vendor_name ?? ''),
              vendorCode: sr.vendor_code ? String(sr.vendor_code) : undefined,
              vendorName: sr.vendor_name ? String(sr.vendor_name) : undefined,
              clientId: sr.client_id ? String(sr.client_id) : undefined,
              contractId: sr.contract_id ? String(sr.contract_id) : undefined,
              facilityId: Number(sr.facility_id ?? 0),
              costRateUsd: Number(sr.cost_rate_usd ?? 0),
              rateType: (String(sr.rate_type ?? 'per_m3') as TenantWorkspaceData['subcontractorRates'][number]['rateType']),
              waterCostM3: Number(sr.water_cost_m3 ?? 0.75),
              asphaltKmRate: Number(sr.asphalt_km_rate ?? 0.5),
              nonAsphaltKmRate: Number(sr.non_asphalt_km_rate ?? 0.58),
              pumpyKmRate: Number(sr.pumpy_km_rate ?? 0.72),
            }))
            : cur.subcontractorRates,
          deliveries: Array.isArray(delRows)
            ? delRows.map((d) => ({
              id: Number(d.id ?? 0),
              facilityId: Number(d.facility_id ?? 0),
              clientId: d.client_id ? String(d.client_id) : undefined,
              contractId: d.contract_id ? String(d.contract_id) : undefined,
              subcontractorId: d.subcontractor_id ? String(d.subcontractor_id) : undefined,
              vendorCode: d.vendor_code ? String(d.vendor_code) : undefined,
              vendorName: d.vendor_name ? String(d.vendor_name) : undefined,
              deliveryDate: String(d.delivery_date ?? '').slice(0, 10),
              qtyLiters: Number(d.qty_liters ?? 0),
              plannedM3: Number(d.planned_m3 ?? 0),
              deliveredM3: Number(d.delivered_m3 ?? (Number(d.qty_liters ?? 0) / 1000)),
              tripCount: Number(d.trip_count ?? 1),
              waybillNo: String(d.waybill_no ?? ''),
              deliveryNoteRef: d.delivery_note_ref ? String(d.delivery_note_ref) : undefined,
              truckPlate: String(d.truck_plate ?? ''),
              driverName: String(d.driver_name ?? ''),
              frcMgL: d.frc_mg_l !== undefined && d.frc_mg_l !== null ? Number(d.frc_mg_l) : null,
              tankerClean: d.tanker_clean !== undefined ? Boolean(d.tanker_clean) : true,
              podSigned: Boolean(d.pod_signed ?? false),
              status: (String(d.status ?? 'Pending') as DeliveryStatus),
              remarks: d.remarks ? String(d.remarks) : undefined,
            }))
            : cur.deliveries,
          clientInvoices: Array.isArray(cInvRows) && cInvRows.length > 0
            ? cInvRows.map((inv) => ({
              id: String(inv.id ?? ''),
              invoiceNo: String(inv.invoice_no ?? ''),
              clientId: inv.client_id ? String(inv.client_id) : undefined,
              contractId: inv.contract_id ? String(inv.contract_id) : undefined,
              clientName: String(inv.client_name ?? ''),
              currency: String(inv.currency ?? 'USD'),
              periodStart: String(inv.period_start ?? '').slice(0, 10),
              periodEnd: String(inv.period_end ?? '').slice(0, 10),
              totalLiters: Number(inv.total_liters ?? 0),
              totalM3: Number(inv.total_m3 ?? 0),
              subtotalUsd: Number(inv.subtotal_usd ?? 0),
              taxUsd: Number(inv.tax_usd ?? 0),
              totalUsd: Number(inv.total_usd ?? 0),
              paidUsd: Number(inv.paid_usd ?? 0),
              dueDate: String(inv.due_date ?? inv.period_end ?? '').slice(0, 10),
              status: (String(inv.status ?? 'draft') as TenantWorkspaceData['clientInvoices'][number]['status']),
              notes: inv.notes ? String(inv.notes) : undefined,
              lines: Array.isArray(inv.lines)
                ? (inv.lines as TenantWorkspaceData['clientInvoices'][number]['lines'])
                : Array.isArray(inv.line_items)
                  ? (inv.line_items as TenantWorkspaceData['clientInvoices'][number]['lines'])
                  : [],
            }))
            : cur.clientInvoices,
          subcontractorInvoices: Array.isArray(sInvRows) && sInvRows.length > 0
            ? sInvRows.map((inv) => ({
              id: String(inv.id ?? ''),
              invoiceNo: String(inv.invoice_no ?? ''),
              subcontractorId: String(inv.subcontractor_id ?? ''),
              subcontractorName: String(inv.subcontractor_name ?? inv.vendor_name ?? ''),
              vendorCode: inv.vendor_code ? String(inv.vendor_code) : undefined,
              vendorName: inv.vendor_name ? String(inv.vendor_name) : undefined,
              clientId: inv.client_id ? String(inv.client_id) : undefined,
              contractId: inv.contract_id ? String(inv.contract_id) : undefined,
              periodStart: String(inv.period_start ?? '').slice(0, 10),
              periodEnd: String(inv.period_end ?? '').slice(0, 10),
              totalLiters: Number(inv.total_liters ?? 0),
              totalM3: Number(inv.total_m3 ?? 0),
              grossAmountUsd: Number(inv.gross_payable_usd ?? inv.total_usd ?? 0),
              retentionUsd: Number(inv.retention_usd ?? 0),
              penaltiesUsd: Number(inv.penalties_usd ?? 0),
              advancesUsd: Number(inv.advances_usd ?? 0),
              netPayableUsd: Number(inv.net_payable_usd ?? inv.total_usd ?? 0),
              totalUsd: Number(inv.total_usd ?? 0),
              paidUsd: Number(inv.paid_usd ?? 0),
              dueDate: String(inv.due_date ?? inv.period_end ?? '').slice(0, 10),
              status: (String(inv.status ?? 'submitted') as TenantWorkspaceData['subcontractorInvoices'][number]['status']),
              waybillBundleRef: inv.waybill_bundle_ref ? String(inv.waybill_bundle_ref) : undefined,
              lines: Array.isArray(inv.lines)
                ? (inv.lines as TenantWorkspaceData['subcontractorInvoices'][number]['lines'])
                : Array.isArray(inv.line_items)
                  ? (inv.line_items as TenantWorkspaceData['subcontractorInvoices'][number]['lines'])
                  : [],
            }))
            : cur.subcontractorInvoices,
          payments: Array.isArray(payRows) && payRows.length > 0
            ? payRows.map((p) => ({
              id: String(p.id ?? ''),
              invoiceType: (String(p.invoice_type ?? 'client') as 'client' | 'subcontractor'),
              invoiceId: String(p.invoice_id ?? ''),
              invoiceNo: String(p.invoice_no ?? p.invoice_id ?? ''),
              amountUsd: Number(p.amount_usd ?? 0),
              currency: (p.currency ? String(p.currency) : 'USD') as InvoicePayment['currency'],
              amountOriginal: p.amount_original !== undefined ? Number(p.amount_original) : undefined,
              fxRegime: p.fx_regime ? (String(p.fx_regime) as InvoicePayment['fxRegime']) : undefined,
              fxRateToUsd: p.fx_rate_to_usd !== undefined ? Number(p.fx_rate_to_usd) : undefined,
              amountUsdEquivalent: p.amount_usd_equivalent !== undefined ? Number(p.amount_usd_equivalent) : undefined,
              paymentMethod: String(p.payment_method ?? 'bank_transfer') as PaymentMethodCode,
              paymentMethodOther: p.payment_method_other ? String(p.payment_method_other) : undefined,
              walletProvider: p.wallet_provider ? String(p.wallet_provider) : undefined,
              senderName: p.sender_name ? String(p.sender_name) : undefined,
              senderPhoneOrWalletId: p.sender_phone_or_wallet_id ? String(p.sender_phone_or_wallet_id) : undefined,
              transferRef: p.transfer_ref ? String(p.transfer_ref) : undefined,
              exchangeOffice: p.exchange_office ? String(p.exchange_office) : undefined,
              referenceNo: String(p.reference_no ?? p.transfer_ref ?? ''),
              receiptAttachmentRef: p.receipt_attachment_ref ? String(p.receipt_attachment_ref) : undefined,
              paidAt: String(p.paid_at ?? p.created_at ?? '').slice(0, 10),
              status: (String(p.status ?? 'pending') as 'pending' | 'confirmed' | 'rejected'),
              notes: p.notes ? String(p.notes) : undefined,
            }))
            : cur.payments,
          users: usersJson?.users
            ? usersJson.users.map((u) => mapBackendUser(u, cur.branding.displayName))
            : cur.users,
          platformPayments: Array.isArray(billingJson?.payments)
            ? (billingJson.payments as Array<Record<string, unknown>>).map((p) => ({
              id: String(p.id ?? ''),
              amountUsd: Number(p.amount_usd ?? 0),
              currency: (p.currency ? String(p.currency) : 'USD') as InvoicePayment['currency'],
              amountOriginal: p.amount_original !== undefined ? Number(p.amount_original) : undefined,
              fxRegime: p.fx_regime ? (String(p.fx_regime) as InvoicePayment['fxRegime']) : undefined,
              fxRateToUsd: p.fx_rate_to_usd !== undefined ? Number(p.fx_rate_to_usd) : undefined,
              amountUsdEquivalent: p.amount_usd_equivalent !== undefined ? Number(p.amount_usd_equivalent) : undefined,
              paymentMethod: String(p.payment_method ?? 'bank_transfer') as PaymentMethodCode,
              paymentMethodOther: p.payment_method_other ? String(p.payment_method_other) : undefined,
              walletProvider: p.wallet_provider ? String(p.wallet_provider) : undefined,
              senderName: p.sender_name ? String(p.sender_name) : undefined,
              senderPhoneOrWalletId: p.sender_phone_or_wallet_id ? String(p.sender_phone_or_wallet_id) : undefined,
              transferRef: p.transfer_ref ? String(p.transfer_ref) : undefined,
              exchangeOffice: p.exchange_office ? String(p.exchange_office) : undefined,
              paymentRef: String(p.payment_ref ?? ''),
              receiptAttachmentRef: p.receipt_attachment_ref ? String(p.receipt_attachment_ref) : undefined,
              status: String(p.status ?? 'pending') as 'pending' | 'verified' | 'rejected',
              createdAt: String(p.created_at ?? '').slice(0, 10),
            }))
            : cur.platformPayments,
          portalInvites: invitesJson?.invites
            ? invitesJson.invites.map((inv) => mapBackendInvite(inv))
            : cur.portalInvites,
          accessAuditLogs: auditJson?.logs
            ? auditJson.logs.map((l) => mapBackendAuditLog(l))
            : cur.accessAuditLogs,
          waterSources: scopedSources
            ? scopedSources.map((ws) => ({
              id: String(ws.id ?? ''),
              tenantId: String(ws.tenant_id ?? cur.info.tenantId ?? cur.info.slug ?? ''),
              vendorId: String(ws.vendor_id ?? ''),
              name: String(ws.name ?? ''),
              code: String(ws.code ?? ''),
              governorate: String(ws.governorate ?? ''),
              district: ws.district ? String(ws.district) : undefined,
              gpsLat: ws.gps_lat !== undefined && ws.gps_lat !== null ? Number(ws.gps_lat) : undefined,
              gpsLng: ws.gps_lng !== undefined && ws.gps_lng !== null ? Number(ws.gps_lng) : undefined,
              ownerName: ws.owner_name ? String(ws.owner_name) : undefined,
              ownerPhone: ws.owner_phone ? String(ws.owner_phone) : undefined,
              authorityApprovalNo: ws.authority_approval_no ? String(ws.authority_approval_no) : undefined,
              dailyCapacityM3: Number(ws.daily_capacity_m3 ?? 0),
              costPerM3Usd: Number(ws.cost_per_m3_usd ?? 0),
              approvalStatus: String(ws.approval_status ?? 'pending_test') as WaterSource['approvalStatus'],
              isBackup: Boolean(ws.is_backup ?? false),
              createdAt: String(ws.created_at ?? ''),
            }))
            : cur.waterSources,
          waterQualityTests: testsJson?.tests ? (testsJson.tests as unknown as TenantWorkspaceData['waterQualityTests']) : cur.waterQualityTests,
          fleetTankers: tankersJson?.tankers ? (tankersJson.tankers as unknown as TenantWorkspaceData['fleetTankers']) : cur.fleetTankers,
          dispatchTrips: tripsJson?.trips ? (tripsJson.trips as unknown as DispatchTrip[]) : cur.dispatchTrips,
          capaIncidents: capasJson?.incidents ? (capasJson.incidents as unknown as TenantWorkspaceData['capaIncidents']) : cur.capaIncidents,
          settlementLedger: settlementsJson?.entries ? (settlementsJson.entries as unknown as TenantWorkspaceData['settlementLedger']) : cur.settlementLedger,
        }));
      } catch {
        // Non-fatal; workspace remains clean without fake seed data
      }
    }

    void hydrateFromBackend();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authSession, hostKey, hydrationTick]);

  // Global real-time cross-screen & cross-tab workspaceSync subscriber
  useEffect(() => {
    if (!authSession || hostKey === 'root') return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const unsubscribe = subscribeWorkspaceSync(() => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        setHydrationTick((n) => n + 1);
      }, 150);
    });
    return () => {
      if (timer) clearTimeout(timer);
      unsubscribe();
    };
  }, [authSession, hostKey]);

  // Load active platform announcements targeted to this tenant once authenticated
  useEffect(() => {
    if (!authSession || hostKey === 'root') {
      setTenantAnnouncements([]);
      return;
    }
    let cancelled = false;
    fetch('/api/tenant/announcements', {
      credentials: 'include',
      headers: { Accept: 'application/json' },
    })
      .then(async (res) => {
        if (cancelled || !res.ok) return;
        const data = (await res.json()) as {
          announcements?: Array<{
            id: string;
            title: string;
            message: string;
            severity: 'info' | 'warning' | 'maintenance';
            dismissible: boolean;
          }>;
        };
        if (!cancelled) {
          setTenantAnnouncements(data.announcements ?? []);
        }
      })
      .catch(() => { });
    return () => {
      cancelled = true;
    };
  }, [authSession, hostKey]);

  // Global Ctrl/Cmd+K Command Palette shortcut (active sessions only)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        if (!activeRole || hostKey === 'root') return;
        e.preventDefault();
        setCommandPaletteOpen((v) => !v);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeRole, hostKey]);

  const activeScopeSlug = hostKey === 'root' ? 'apex' : (datasets[hostKey]?.info.slug ?? hostKey);
  const activeUserScopeId = activeRole ? `${activeRole}` : 'anon';

  const activeThemePref = useMemo<UserThemePreference | null>(() => {
    void themePrefVersion;
    if (!activeRole || hostKey === 'root') return null;
    return loadUserThemePreference(activeScopeSlug, activeUserScopeId);
  }, [activeRole, hostKey, activeScopeSlug, activeUserScopeId, themePrefVersion]);

  useEffect(() => {
    const tenantRec = hostKey === 'root' ? null : datasets[hostKey];
    const effective = resolveEffectiveTheme({
      apexPresetId: 'executive_slate',
      tenantDefaults: tenantRec
        ? {
          primary: tenantRec.branding.primaryColor,
          secondary: tenantRec.branding.secondaryColor,
          accent: tenantRec.branding.accentColor,
        }
        : undefined,
      userPreference: activeThemePref,
    });
    applyEffectiveThemeTokens(effective);
  }, [hostKey, datasets, activeThemePref]);

  const activeVendorMedia = useMemo<MediaAsset[]>(() => {
    if (hostKey === 'root') return [];
    const tenantRec = datasets[hostKey];
    if (!tenantRec) return [];
    const slug = tenantRec.info.slug ?? hostKey;
    return (
      vendorMediaBySlug[slug] ??
      createVendorSeedMedia(slug, tenantRec.branding.displayName, tenantRec.branding.primaryColor)
    );
  }, [hostKey, datasets, vendorMediaBySlug]);

  const activeUserProfile = useMemo<UserProfileRecord>(() => {
    void profileVersion;
    const role: WtsPortalRole = authSession?.role ?? activeRole ?? 'vendor_admin';
    const tenantName = hostKey === 'root' ? 'WTS Platform' : (datasets[hostKey]?.branding.displayName ?? activeScopeSlug);
    const displayName =
      authSession?.fullName ||
      (INITIAL_STRICT_AUTH
        ? ''
        : role === 'vendor_admin'
          ? `${tenantName} Admin`
          : role.replace(/_/g, ' '));
    const email =
      authSession?.email ||
      (INITIAL_STRICT_AUTH ? '' : `user@${activeScopeSlug}.${CONFIGURED_ROOT_DOMAIN}`);
    const initials = (displayName || role)
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 2)
      .map((part) => part[0]?.toUpperCase() || '')
      .join('');
    const fallback: UserProfileRecord = {
      userId: authSession?.userId ?? activeUserScopeId,
      tenantSlug: authSession?.tenantSlug ?? activeScopeSlug,
      role,
      displayName,
      email,
      locale,
      timezone: 'Asia/Aden',
      avatarInitials: initials || 'U',
      notifications: { email: true, capa: true, delivery: true, quietHoursEnabled: false },
      sessionVersion: 1,
      updatedAt: new Date().toISOString(),
    };
    return loadLocalUserProfile(fallback);
  }, [authSession, activeRole, hostKey, datasets, activeScopeSlug, activeUserScopeId, locale, profileVersion]);

  function applyAuthenticatedSession(session: AuthenticatedSession) {
    setAuthSession(session);
    setActiveRole(session.role);
    setActiveTab(defaultTabForRole(session.role));
    setSelectedClientId(session.clientId ?? 'all');
    setSelectedSubcontractorId(session.subcontractorId ?? 'all');
    setSelectedSourceId(session.sourceId ?? '');
    setSelectedBeneficiaryId(session.beneficiaryId ?? 0);
    setGateAlert(null);
    setInviteError(null);
    setMobileMenuOpen(false);
    setExcelModalOpen(false);
    setExcelInitialProfile('generic_wts');
  }

  // Strict session verification on boot / host switch: verify HttpOnly session via GET /api/auth/me.
  useEffect(() => {
    if (!INITIAL_STRICT_AUTH || hostKey === 'root') {
      setAuthChecking(false);
      return;
    }

    let cancelled = false;
    setAuthChecking(true);

    fetchCurrentSession(hostKey).then((res) => {
      if (cancelled) return;
      if (res.authenticated && res.session) {
        if (parsedCurrentHost.requiredRole && parsedCurrentHost.requiredRole !== res.session.role) {
          setAuthSession(null);
          setActiveRole(null);
        } else {
          applyAuthenticatedSession(res.session);
        }
      } else {
        setAuthSession(null);
        setActiveRole(null);
      }
      setAuthChecking(false);
    });

    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hostKey]);

  function updateActiveTenant(updater: (current: TenantWorkspaceData) => TenantWorkspaceData) {
    if (hostKey === 'root') return;
    setDatasets((prev) => {
      const current = prev[hostKey];
      if (!current) return prev;
      return {
        ...prev,
        [hostKey]: updater(current),
      };
    });
  }

  function resetPortalState(nextRole: WtsPortalRole | null) {
    // Clear any cached portal/walkthrough session keys to enforce strict isolation across role switches
    try {
      if (typeof window !== 'undefined' && window.sessionStorage) {
        window.sessionStorage.removeItem('wts_portal_token');
        window.sessionStorage.removeItem('wts_active_role');
        window.sessionStorage.removeItem('wts_active_scope');
      }
    } catch {
      // ignore storage errors in restricted iframes
    }
    setActiveRole(nextRole);
    setActiveTab(nextRole ? defaultTabForRole(nextRole) : 'control-plane');
    setSelectedClientId('all');
    setSelectedSubcontractorId('all');
    setSelectedSourceId('');
    setSelectedBeneficiaryId(0);
    setGateAlert(null);
    setInviteError(null);
    setActiveInviteLabel(null);
    setMobileMenuOpen(false);
    setExcelModalOpen(false);
    setExcelInitialProfile('generic_wts');
  }

  function applyRedeemedInviteInMemory(matched: PortalInviteLink) {
    setActiveRole(matched.portalRole);
    setActiveTab(defaultTabForRole(matched.portalRole));
    setSelectedClientId(matched.clientId ?? 'all');
    setSelectedSubcontractorId(matched.subcontractorId ?? 'all');
    setSelectedSourceId(matched.sourceId ?? '');
    setSelectedBeneficiaryId(matched.beneficiaryId ?? 0);
    setActiveInviteLabel(matched.label);
    setInviteError(null);
    setGateAlert(null);
    setMobileMenuOpen(false);
    setExcelModalOpen(false);
    setExcelInitialProfile('generic_wts');
  }

  // Auto-read ?invite=<token>, /invite/<portal>/<token>, or ?reset_token=<token> from URL
  useEffect(() => {
    if (typeof window === 'undefined' || hostKey === 'root' || !activeTenant) return;
    const searchParams = new URLSearchParams(window.location.search);
    const resetTok = searchParams.get('reset_token')?.trim();
    if (resetTok) {
      setPendingResetToken(resetTok);
      try {
        window.history.replaceState({}, document.title, '/');
      } catch {
        // ignore restricted history API errors
      }
      return;
    }

    const route = parseInviteRouteFromLocation(window.location.pathname, window.location.search);
    if (!route) return;

    const activeSlug = (activeTenant.info.slug ?? hostKey).toLowerCase();
    if (
      parsedCurrentHost.tenantSlug &&
      parsedCurrentHost.tenantSlug.toLowerCase() !== activeSlug
    ) {
      const denialAudit = createAuditEntry({
        tenantId: activeTenant.info.tenantId ?? activeSlug,
        actorRole: route.portalRole ?? 'client_portal',
        action: 'host.cross_tenant_denied',
        resourceType: 'portal_invite_links',
        resourceId: parsedCurrentHost.canonicalHost,
        targetRole: route.portalRole,
        outcome: 'denied',
        reason: `Cross-tenant host mismatch: '${parsedCurrentHost.canonicalHost}' cannot redeem invite for '${activeSlug}'.`,
      });
      updateActiveTenant((cur) => ({
        ...cur,
        accessAuditLogs: [denialAudit, ...(cur.accessAuditLogs ?? [])],
      }));
      setInviteError(denialAudit.reason ?? 'Cross-tenant host mismatch denied.');
      return;
    }

    // Scrub invite token from the browser URL bar before/after inspection
    try {
      window.history.replaceState({}, document.title, '/');
    } catch {
      // ignore restricted history API errors
    }

    // Hold invite token in memory for first-login password/MFA acceptance flow on LandingPage
    setPendingInviteRoute(route);
    if (!INITIAL_STRICT_AUTH && route.portalRole) {
      const result = redeemPortalInvite({
        invites: activeTenant.portalInvites ?? [],
        tenantId: activeTenant.info.tenantId ?? activeTenant.info.slug ?? hostKey,
        incomingHost: window.location.hostname,
        portalRole: route.portalRole,
        rawToken: route.token,
        rootDomain: CONFIGURED_ROOT_DOMAIN,
        hostOptions: getHostParseOptions(window.location.hostname),
      });

      updateActiveTenant((cur) => ({
        ...cur,
        portalInvites: result.invites,
        accessAuditLogs: [result.audit, ...(cur.accessAuditLogs ?? [])],
      }));

      if (result.ok && 'matched' in result) {
        setPendingInviteRoute(null);
        applyRedeemedInviteInMemory(result.matched);
      } else {
        setActiveRole(null);
        setActiveInviteLabel(null);
        setInviteError('error' in result ? result.error : 'Invite redemption failed.');
      }
    } else {
      void redeemInviteOnBackend;
    }
    // Run once on initial URL load
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function handleOpenExcelAdapter(profile: WorkbookAdapterProfile) {
    setExcelInitialProfile(profile);
    setExcelModalOpen(true);
  }

  function handleChangeHostKey(nextKey: HostPreviewKey) {
    setHostKey(nextKey);
    resetPortalState(null);
  }

  async function handleSubmitOnboardingRequest(
    params: Omit<CreateOnboardingParams, 'existingSlugs'>,
  ): Promise<{ ok: true; request: VendorOnboardingRequest } | { ok: false; error: string }> {
    const res = createVendorOnboardingRequest({
      ...params,
      existingSlugs: existingVendorSlugs,
    });
    if (activeTenant) {
      updateActiveTenant((cur) => ({
        ...cur,
        accessAuditLogs: [res.audit, ...(cur.accessAuditLogs ?? [])],
      }));
    }
    if (!res.ok || !('request' in res)) {
      return { ok: false, error: 'error' in res ? res.error : 'Onboarding request failed.' };
    }
    if (INITIAL_STRICT_AUTH) {
      try {
        const apiRes = await fetch('/api/onboarding/requests', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            'X-Requested-With': 'XMLHttpRequest',
          },
          body: JSON.stringify({
            org_name: params.orgName,
            slug: res.request.slug,
            tax_id: params.taxId,
            admin_full_name: params.adminFullName,
            admin_email: params.adminEmail,
            invite_preference: params.invitePreference,
            admin_password: params.adminPassword,
            bank_details: params.bankDetails,
            logo_url: params.logoUrl,
            brand_primary: params.brandPrimary,
            brand_secondary: params.brandSecondary,
            brand_accent: params.brandAccent,
            plan_code: params.planCode,
            billing_cycle: params.billingCycle,
            billing_cycle_other: params.billingCycleOther,
          }),
          signal: AbortSignal.timeout(15000),
        });
        if (!apiRes.ok) {
          const errBody = (await apiRes.json().catch(() => ({}))) as { detail?: string; request_id?: string };
          const reqId = apiRes.headers.get('x-request-id') || errBody.request_id || undefined;
          return { ok: false, error: formatApiError(apiRes.status, errBody.detail, reqId) };
        }
        const created = (await apiRes.json().catch(() => ({}))) as { id?: string };
        if (created.id) {
          res.request.id = String(created.id);
        }
      } catch {
        return { ok: false, error: 'Network error submitting vendor registration request.' };
      }
    }
    setOnboardingRequests((prev) => [res.request, ...prev]);
    return { ok: true, request: res.request };
  }

  function handleLookupVendorWorkspace(rawSlugOrHost: string): { ok: boolean; error?: string } {
    const cleaned = rawSlugOrHost.trim().toLowerCase();
    const rootSuffix = `.${CONFIGURED_ROOT_DOMAIN.toLowerCase()}`;
    const slug = cleaned.endsWith(rootSuffix)
      ? cleaned.slice(0, -rootSuffix.length).split('.').pop() ?? ''
      : cleaned;
    if (!/^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/.test(slug) || slug.includes('--')) {
      return {
        ok: false,
        error: `Enter a valid lowercase slug or <slug>.${CONFIGURED_ROOT_DOMAIN} host.`,
      };
    }
    const signInCheck = canVendorSignIn(slug, onboardingRequests, provisionedTenants);
    if (!signInCheck.allowed) {
      return {
        ok: false,
        error: signInCheck.reason ?? `Workspace '${slug}' is not approved for sign-in.`,
      };
    }
    if (!datasets[slug]) {
      return {
        ok: false,
        error: `Workspace '${slug}.${CONFIGURED_ROOT_DOMAIN}' is not provisioned.`,
      };
    }
    if (
      typeof window !== 'undefined' &&
      !isPreviewHostMode &&
      parsedCurrentHost.isRoot &&
      !parsedCurrentHost.isLoopback
    ) {
      window.location.assign(`https://${slug}.${CONFIGURED_ROOT_DOMAIN}`);
      return { ok: true };
    }
    setHostKey(slug);
    resetPortalState(null);
    return { ok: true };
  }

  async function handleVendorLogin(
    email: string,
    password: string,
    options?: { mfaCode?: string; selectedPortal?: WtsPortalRole },
  ): Promise<{ ok: boolean; error?: string }> {
    if (hostKey === 'root') {
      return { ok: false, error: 'Please sign in from your assigned vendor subdomain.' };
    }
    if (
      parsedCurrentHost.tenantSlug &&
      parsedCurrentHost.tenantSlug.toLowerCase() !== hostKey.toLowerCase()
    ) {
      return {
        ok: false,
        error: `HTTP 403 · Host '${parsedCurrentHost.canonicalHost}' cannot sign into '${hostKey}'.`,
      };
    }

    const res = await runWithFeedback(
      () =>
        loginWithCredentials({
          email,
          password,
          mfaCode: options?.mfaCode,
          selectedPortal: options?.selectedPortal,
          expectedSlug: hostKey,
        }),
      {
        label: t('feedback.signingIn'),
        mode: 'blocking',
        delayShowMs: 0,
      },
    );
    if (!res.ok || !('session' in res)) {
      setAuthSession(null);
      setActiveRole(null);
      return {
        ok: false,
        error: localizeAuthError(
          'status' in res ? res.status : 401,
          'error' in res ? res.error : undefined,
          locale,
        ),
      };
    }

    if (parsedCurrentHost.requiredRole && parsedCurrentHost.requiredRole !== res.session.role) {
      await logoutSession();
      setAuthSession(null);
      setActiveRole(null);
      return {
        ok: false,
        error: localizeAuthError(
          403,
          `Portal subdomain mismatch: Host '${parsedCurrentHost.canonicalHost}' is locked to '${parsedCurrentHost.requiredRole}'.`,
          locale,
        ),
      };
    }

    applyAuthenticatedSession(res.session);
    return { ok: true };
  }

  async function handlePreviewRegisterMfa(email: string) {
    return fetchRegisterMfaPreviewOnBackend(email);
  }

  async function handlePartnerRegister(
    payload: PartnerSelfRegisterSubmission,
  ): Promise<{ ok: boolean; error?: string }> {
    if (hostKey === 'root') {
      return { ok: false, error: 'Please register from your assigned workspace subdomain.' };
    }
    const res = await runWithFeedback(
      () =>
        registerPartnerOnBackend({
          ...payload,
          expectedSlug: hostKey,
        }),
      {
        label: t('portalAuth.registering'),
        mode: 'blocking',
        delayShowMs: 0,
      },
    );
    if (!res.ok || !('session' in res)) {
      return {
        ok: false,
        error: localizeAuthError(
          'status' in res ? res.status : 400,
          'error' in res ? res.error : undefined,
          locale,
        ),
      };
    }
    applyAuthenticatedSession(res.session);
    notifyWorkspaceMutated(
      ['clients', 'subcontractors', 'water_sources', 'facilities', 'beneficiaries', 'users'],
      'App.handlePartnerRegister',
    );
    return { ok: true };
  }

  function handleSessionPatched(patch: Partial<AuthenticatedSession>) {
    setAuthSession((prev) => (prev ? { ...prev, ...patch } : prev));
  }

  async function handleForgotPassword(
    email: string,
  ): Promise<{ ok: boolean; message?: string; error?: string }> {
    const res = await requestForgotPasswordOnBackend(email);
    if (!res.ok) {
      return { ok: false, error: localizeAuthError(res.status, res.error, locale) };
    }
    return { ok: true, message: res.message };
  }

  async function handleResetPassword(params: {
    token: string;
    newPassword: string;
  }): Promise<{ ok: boolean; error?: string }> {
    const res = await confirmResetPasswordOnBackend(params);
    if (!res.ok) {
      return { ok: false, error: localizeAuthError(res.status, res.error, locale) };
    }
    return { ok: true };
  }

  async function handleInspectInvite(params: {
    portalRole?: WtsPortalRole;
    token: string;
  }) {
    if (!INITIAL_STRICT_AUTH) {
      const candidate = (activeTenant?.portalInvites ?? []).find((i) => i.rawToken === params.token);
      if (!candidate) return { ok: false, error: localizeAuthError(404, 'Invite link not found.', locale) };
      return {
        ok: true,
        portalRole: candidate.portalRole as WtsPortalRole,
        partyLabel: candidate.partyLabel,
        expiresAt: candidate.expiresAt,
        inviteEmail: candidate.inviteEmail,
        emailDomain: candidate.emailDomain,
        requireMfa: candidate.requireMfa,
        label: candidate.label,
      };
    }
    const res = await inspectInviteOnBackend(params);
    if (!res.ok || !res.invite) {
      return { ok: false, error: localizeAuthError(401, res.error, locale) };
    }
    return {
      ok: true,
      portalRole: (res.portalRole ?? res.invite.portal_role) as WtsPortalRole,
      partyLabel: res.partyLabel ?? res.invite.party_label,
      expiresAt: res.invite.expires_at,
      inviteEmail: res.invite.invite_email,
      emailDomain: res.invite.email_domain,
      requireMfa: res.invite.require_mfa,
      label: res.invite.label,
      suggestedMfaSecret: res.suggestedMfaSecret,
      suggestedOtpauthUri: res.suggestedOtpauthUri,
    };
  }

  async function handleAcceptInvite(
    payload: AcceptInviteFormSubmission,
  ): Promise<{ ok: boolean; error?: string }> {
    if (!activeTenant || hostKey === 'root') {
      return { ok: false, error: 'Accept invitations from your assigned tenant subdomain.' };
    }
    if (INITIAL_STRICT_AUTH) {
      const res = await runWithFeedback(
        () =>
          acceptInviteOnBackend({
            portalRole: payload.portalRole,
            token: payload.token,
            fullName: payload.fullName,
            email: payload.email,
            password: payload.password,
            enableMfa: payload.enableMfa,
            mfaSecret: payload.mfaSecret,
            mfaCode: payload.mfaCode,
            expectedSlug: hostKey,
          }),
        {
          label: t('portalSelector.acceptingInvite'),
          mode: 'blocking',
          delayShowMs: 0,
        },
      );
      if (!res.ok || !('session' in res)) {
        return { ok: false, error: 'error' in res ? res.error : 'Could not accept invitation.' };
      }
      setPendingInviteRoute(null);
      applyAuthenticatedSession(res.session);
      return { ok: true };
    }

    const res = acceptPortalInvite({
      invites: activeTenant.portalInvites ?? [],
      tenantId: activeTenant.info.tenantId ?? activeTenant.info.slug ?? hostKey,
      incomingHost: typeof window === 'undefined' ? 'localhost' : window.location.hostname,
      portalRole: (payload.portalRole && payload.portalRole !== 'vendor_admin'
        ? payload.portalRole
        : 'client_portal') as InvitePortalRole,
      rawToken: payload.token,
      fullName: payload.fullName,
      email: payload.email,
      password: payload.password,
      enableMfa: payload.enableMfa,
      mfaCode: payload.mfaCode,
      rootDomain: CONFIGURED_ROOT_DOMAIN,
      hostOptions:
        typeof window === 'undefined'
          ? { allowPreviewHosts: true }
          : getHostParseOptions(window.location.hostname),
    });
    updateActiveTenant((cur) => ({
      ...cur,
      portalInvites: res.invites,
      accessAuditLogs: [res.audit, ...(cur.accessAuditLogs ?? [])],
    }));
    if (!res.ok || !('matched' in res)) {
      return { ok: false, error: 'error' in res ? res.error : 'Could not accept invitation.' };
    }
    setPendingInviteRoute(null);
    applyRedeemedInviteInMemory(res.matched);
    return { ok: true };
  }

  async function handleLogout() {
    await runWithFeedback(
      async () => {
        clearAllFormDrafts();
        if (INITIAL_STRICT_AUTH) {
          await logoutSession();
        }
        setAuthSession(null);
        resetPortalState(null);
      },
      {
        label: t('feedback.signingOut'),
        mode: 'blocking',
        delayShowMs: 0,
      },
    );
  }

  function handleEnterPortal(role: WtsPortalRole) {
    // Hard block unauthenticated portal entry in production / strict-auth mode
    if (INITIAL_STRICT_AUTH) {
      const emailInput =
        typeof document !== 'undefined'
          ? (document.getElementById('vendor-login-email') as HTMLInputElement | null)
          : null;
      emailInput?.focus();
      return;
    }
    const signInCheck = canVendorSignIn(hostKey, onboardingRequests, provisionedTenants);
    if (hostKey !== 'root' && !signInCheck.allowed) {
      setInviteError(signInCheck.reason ?? 'This vendor workspace cannot sign in yet.');
      return;
    }
    // Enforce cross-tenant host isolation if request host binds to a different tenant slug
    if (
      hostKey !== 'root' &&
      parsedCurrentHost.tenantSlug &&
      parsedCurrentHost.tenantSlug.toLowerCase() !== hostKey.toLowerCase()
    ) {
      const reason = `HTTP 403 · Host '${parsedCurrentHost.canonicalHost}' is bound to '${parsedCurrentHost.tenantSlug}' and cannot access '${hostKey}'.`;
      updateActiveTenant((cur) => ({
        ...cur,
        accessAuditLogs: [
          createAuditEntry({
            tenantId: cur.info.tenantId ?? cur.info.slug ?? hostKey,
            actorRole: role,
            action: 'host.cross_tenant_denied',
            resourceType: 'host_guard',
            resourceId: parsedCurrentHost.canonicalHost,
            targetRole: role,
            outcome: 'denied',
            reason,
          }),
          ...(cur.accessAuditLogs ?? []),
        ],
      }));
      setInviteError(reason);
      return;
    }
    // Only vendor_admin may sign in directly from the locked home screen unless walkthrough is explicitly enabled
    if (role !== 'vendor_admin' && !SHOW_WALKTHROUGH) {
      setInviteError('External partner portals require a vendor-issued hidden invite link.');
      return;
    }
    if (parsedCurrentHost.requiredRole && parsedCurrentHost.requiredRole !== role) {
      setInviteError(
        `Host '${parsedCurrentHost.canonicalHost}' is locked to '${parsedCurrentHost.requiredRole}'.`,
      );
      return;
    }
    resetPortalState(role);
  }

  // Reject unapproved / legacy domains fail-closed
  if (!parsedCurrentHost.valid) {
    return (
      <div
        dir={dir}
        className="min-h-screen bg-[#0B1120] text-slate-100 flex items-center justify-center p-6"
      >
        <div className="max-w-md w-full rounded-lg border border-red-800/80 bg-[#0F172A] p-6 space-y-3">
          <div className="text-xs font-mono text-red-400 dir-ltr">
            {t('common.unapprovedHostBadge')}
          </div>
          <h1 className="text-xl font-semibold text-slate-50">
            {t('common.unapprovedHostTitle')}
          </h1>
          <p className="text-xs text-slate-400 leading-relaxed">
            {parsedCurrentHost.reason ??
              t('common.unapprovedHostFallback', { domain: CONFIGURED_ROOT_DOMAIN })}
          </p>
        </div>
      </div>
    );
  }

  const simulatedHostLabel =
    hostKey === 'root'
      ? t('common.previewApexLabel', { domain: CONFIGURED_ROOT_DOMAIN })
      : t('common.previewVendorLabel', {
        host: activeTenant?.info.subdomain ?? `${hostKey}.${CONFIGURED_ROOT_DOMAIN}`,
      });

  const previewHostBar = isPreviewHostMode ? (
    <div
      role="region"
      aria-label="Simulated host mode"
      className="print:hidden bg-slate-950 border-b border-slate-800 px-4 sm:px-6 py-1.5 flex flex-wrap items-center justify-between gap-2 text-[11px]"
    >
      <div className="flex items-center gap-2 text-slate-300">
        <span className="font-semibold text-amber-300">{t('common.previewHost')}</span>
        <span aria-hidden="true">·</span>
        <span className="font-mono dir-ltr">{hostKey === 'root' ? CONFIGURED_ROOT_DOMAIN : (activeTenant?.info.subdomain ?? `${hostKey}.${CONFIGURED_ROOT_DOMAIN}`)}</span>
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        {availableHostKeys.map((item) => (
          <button
            key={item.key}
            type="button"
            aria-pressed={hostKey === item.key}
            onClick={() => handleChangeHostKey(item.key)}
            className={`px-2 py-0.5 rounded font-mono text-[11px] transition-colors dir-ltr ${hostKey === item.key
                ? 'bg-sky-700 text-white'
                : 'bg-slate-900 border border-slate-800 text-slate-400 hover:text-slate-100'
              }`}
          >
            {item.label}
          </button>
        ))}
      </div>
    </div>
  ) : null;

  // Dedicated hidden Super Admin Control Plane route (strictly on apex host /super-admin)
  const isSuperAdminRoute =
    typeof window !== 'undefined' &&
    hostKey === 'root' &&
    (parsedCurrentHost.isRoot || parsedCurrentHost.isLoopback) &&
    (window.location.pathname === '/super-admin' ||
      window.location.pathname.startsWith('/super-admin/'));

  if (isSuperAdminRoute) {
    return (
      <Suspense
        fallback={
          <BrandedSuspenseFallback
            brand={{
              brandName: 'WTS ERP',
              logoUrl: '/assets/wts_logo.png',
              primaryColor: '#1B54B2',
              accentColor: '#14B8A6',
            }}
            label={t('feedback.loadingWindow')}
          />
        }
      >
        <SuperAdminConsole rootDomain={CONFIGURED_ROOT_DOMAIN} />
      </Suspense>
    );
  }

  // ---------------------------------------------------------------------------
  // Strict Session Verification Gate (prevents any unauthenticated data flash)
  // ---------------------------------------------------------------------------
  if (INITIAL_STRICT_AUTH && hostKey !== 'root' && authChecking) {
    return (
      <BrandedSuspenseFallback
        brand={{
          brandName: activeTenant?.branding.displayName || 'WTS ERP',
          logoUrl: activeTenant?.branding.logoUrl,
          primaryColor: activeTenant?.branding.primaryColor || '#1B54B2',
          accentColor: activeTenant?.branding.accentColor,
        }}
        label={t('vendorLogin.verifyingSession')}
      />
    );
  }

  // ---------------------------------------------------------------------------
  // Subdomain-Isolated Landing Page (Neutral Apex OR Standalone Vendor Host)
  // ---------------------------------------------------------------------------
  if (hostKey === 'root' || !activeTenant || !activeRole || (INITIAL_STRICT_AUTH && !authSession)) {
    return (
      <div dir={dir} className="min-h-screen bg-[#0B1120] flex flex-col">
        {previewHostBar}
        {inviteError && (
          <div
            role="alert"
            className="bg-red-950/80 border-b border-red-800/80 px-6 py-3 flex items-center justify-between gap-4 text-xs text-red-200"
          >
            <span>{t('common.portalInviteDenied', { error: inviteError })}</span>
            <button
              type="button"
              onClick={() => setInviteError(null)}
              className="text-red-300 hover:text-white px-2 py-0.5"
            >
              {t('common.dismiss')}
            </button>
          </div>
        )}
        {hostKey !== 'root' && !activeTenant && (
          <div
            role="alert"
            className="bg-amber-950/80 border-b border-amber-800/80 px-6 py-3 flex items-center justify-between gap-4 text-xs text-amber-200"
          >
            <span>
              {canVendorSignIn(hostKey, onboardingRequests, provisionedTenants).reason ??
                `Vendor workspace '${hostKey}' is not provisioned or approved.`}
            </span>
            <button
              type="button"
              onClick={() => handleChangeHostKey('root')}
              className="text-amber-200 hover:text-white underline px-2 py-0.5"
            >
              {t('common.returnTo', { host: CONFIGURED_ROOT_DOMAIN })}
            </button>
          </div>
        )}
        <LandingPage
          hostKey={hostKey}
          rootDomain={CONFIGURED_ROOT_DOMAIN}
          onChangeHostKey={handleChangeHostKey}
          activeTenant={activeTenant}
          onEnterPortal={handleEnterPortal}
          onVendorLogin={handleVendorLogin}
          onPartnerRegister={handlePartnerRegister}
          onPreviewRegisterMfa={handlePreviewRegisterMfa}
          onAcceptInvite={handleAcceptInvite}
          onInspectInvite={handleInspectInvite}
          onForgotPassword={handleForgotPassword}
          onResetPassword={handleResetPassword}
          pendingInvite={pendingInviteRoute}
          pendingResetToken={pendingResetToken}
          strictAuth={INITIAL_STRICT_AUTH}
          allowDemoBypass={!INITIAL_STRICT_AUTH && isPreviewHostMode}
          onOpenVendorRegistration={
            hostKey === 'root'
              ? (tab = 'login') => {
                setRegistrationModalTab(tab);
                setRegistrationModalOpen(true);
              }
              : undefined
          }
          onLookupVendorWorkspace={handleLookupVendorWorkspace}
          showHostSwitcher={SHOW_WALKTHROUGH}
          availableHostKeys={availableHostKeys}
          vendorMedia={activeVendorMedia}
        />
        {hostKey === 'root' && registrationModalOpen && (
          <VendorRegistrationModal
            existingSlugs={existingVendorSlugs}
            rootDomain={CONFIGURED_ROOT_DOMAIN}
            initialTab={registrationModalTab}
            onLookupVendorWorkspace={handleLookupVendorWorkspace}
            onClose={() => setRegistrationModalOpen(false)}
            onSubmit={handleSubmitOnboardingRequest}
          />
        )}
      </div>
    );
  }

  const isWriteBlocked = isWriteBlockedByBillingGate(
    activeTenant.info.subscriptionStatus,
    activeTenant.info.gracePeriodEndsAt,
  );

  function enforceBillingGate(): void {
    assertWriteAllowed(
      activeTenant!.info.subscriptionStatus,
      activeTenant!.info.gracePeriodEndsAt,
    );
  }

  // ---------------------------------------------------------------------------
  // Tenant Mutation Handlers (Guarded by HTTP 402 Billing Gate)
  // ---------------------------------------------------------------------------
  async function handleUpdateFacility(facilityId: number, patch: Partial<HealthFacility>) {
    setGateAlert(null);
    enforceBillingGate();
    // Enforce v9 client-side field guard (mirrors backend HTTP 403)
    const cleanPatch: Partial<HealthFacility> =
      activeRole === 'client_portal'
        ? {
          ...(patch.name !== undefined ? { name: patch.name } : {}),
          ...(patch.hubFo !== undefined ? { hubFo: patch.hubFo } : {}),
          ...(patch.destination !== undefined ? { destination: patch.destination } : {}),
          ...(patch.ltaRateId !== undefined ? { ltaRateId: patch.ltaRateId } : {}),
          ...(patch.monthlyLiters !== undefined ? { monthlyLiters: patch.monthlyLiters } : {}),
          ...(patch.durationMonths !== undefined ? { durationMonths: patch.durationMonths } : {}),
        }
        : patch;

    if (INITIAL_STRICT_AUTH && authSession) {
      const endpoint =
        activeRole === 'client_portal'
          ? `/api/client/facilities/${facilityId}`
          : `/api/admin/facilities/${facilityId}`;
      const apiBody: Record<string, unknown> = {};
      if (cleanPatch.name !== undefined) apiBody.name = cleanPatch.name;
      if (cleanPatch.hubFo !== undefined) apiBody.hub_fo = cleanPatch.hubFo;
      if (cleanPatch.destination !== undefined) apiBody.destination = cleanPatch.destination;
      if (cleanPatch.ltaRateId !== undefined) apiBody.lta_rate_id = cleanPatch.ltaRateId;
      if (cleanPatch.monthlyLiters !== undefined) apiBody.monthly_liters = cleanPatch.monthlyLiters;
      if (cleanPatch.durationMonths !== undefined) apiBody.duration_months = cleanPatch.durationMonths;
      if (activeRole === 'vendor_admin') {
        if (cleanPatch.kmAsphalt !== undefined) apiBody.km_asphalt = cleanPatch.kmAsphalt;
        if (cleanPatch.kmNonAsphalt !== undefined) apiBody.km_non_asphalt = cleanPatch.kmNonAsphalt;
        if (cleanPatch.kmPumpy !== undefined) apiBody.km_pumpy = cleanPatch.kmPumpy;
      }
      const res = await fetch(endpoint, {
        method: 'PUT',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'X-Requested-With': 'XMLHttpRequest',
        },
        body: JSON.stringify(apiBody),
        signal: AbortSignal.timeout(15000),
      });
      if (!res.ok) {
        const errBody = (await res.json().catch(() => ({}))) as { detail?: string; request_id?: string };
        const reqId = res.headers.get('x-request-id') || errBody.request_id || undefined;
        throw new Error(formatApiError(res.status, errBody.detail, reqId));
      }
    }

    updateActiveTenant((cur) => ({
      ...cur,
      facilities: cur.facilities.map((f) => (f.id === facilityId ? { ...f, ...cleanPatch } : f)),
    }));
    notifyWorkspaceMutated(['facilities', 'budget_lines'], 'App.handleUpdateFacility');
  }

  function inferSyncDomainsFromUrl(url: string): WorkspaceSyncDomain[] {
    const lower = url.toLowerCase();
    if (lower.includes('/clients')) return ['clients', 'budget_lines'];
    if (lower.includes('/subcontractors') || lower.includes('subcontractor-rate'))
      return ['subcontractors', 'rate_lines'];
    if (lower.includes('/beneficiaries') || lower.includes('/facilities') || lower.includes('budget-lines'))
      return ['facilities', 'beneficiaries', 'budget_lines'];
    if (lower.includes('/water-sources') || lower.includes('/water-quality-tests'))
      return ['water_sources'];
    if (lower.includes('/deliveries') || lower.includes('/dispatch-trips') || lower.includes('/waybills'))
      return ['deliveries', 'waybills'];
    if (lower.includes('/invoices') || lower.includes('/payments') || lower.includes('/settlement'))
      return ['invoices', 'accounting_gl'];
    if (lower.includes('/users') || lower.includes('/invites')) return ['users'];
    return ['all'];
  }

  async function persistTenantMutation<T = Record<string, unknown>>(
    url: string,
    method: 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    body?: Record<string, unknown>,
  ): Promise<T | null> {
    if (!INITIAL_STRICT_AUTH || !authSession) return null;
    const headers: Record<string, string> = {
      Accept: 'application/json',
      'X-Requested-With': 'XMLHttpRequest',
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(method === 'POST' ? { 'Idempotency-Key': createIdempotencyKey(url) } : {}),
    };
    const res = await fetch(url, {
      method,
      credentials: 'include',
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) {
      const errBody = (await res.json().catch(() => ({}))) as { detail?: string; request_id?: string };
      const reqId = res.headers.get('x-request-id') || errBody.request_id || undefined;
      if (res.status === 401) {
        emitSessionExpired({ scope: 'tenant' });
      }
      const msg = formatApiError(res.status, errBody.detail, reqId);
      setGateAlert(msg);
      throw new Error(msg);
    }
    notifyWorkspaceMutated(inferSyncDomainsFromUrl(url), 'App.persistTenantMutation');
    const text = await res.text();
    if (!text) return null;
    try {
      return JSON.parse(text) as T;
    } catch {
      return null;
    }
  }

  function handleUpsertDelivery(payload: Omit<DailyDelivery, 'id'>) {
    try {
      setGateAlert(null);
      enforceBillingGate();
      updateActiveTenant((cur) => {
        const existingIdx = cur.deliveries.findIndex(
          (d) => d.facilityId === payload.facilityId && d.deliveryDate === payload.deliveryDate,
        );
        if (existingIdx >= 0) {
          const updated = [...cur.deliveries];
          updated[existingIdx] = { ...updated[existingIdx], ...payload };
          return { ...cur, deliveries: updated };
        }
        const nextId = cur.deliveries.reduce((m, d) => Math.max(m, d.id), 100) + 1;
        return {
          ...cur,
          deliveries: [...cur.deliveries, { id: nextId, ...payload }],
        };
      });
      if (INITIAL_STRICT_AUTH && authSession) {
        const endpoint =
          activeRole === 'subcontractor_portal'
            ? '/api/subcontractor/deliveries'
            : '/api/admin/deliveries';
        void persistTenantMutation<{ id?: number }>(endpoint, 'POST', {
          facility_id: payload.facilityId,
          delivery_date: payload.deliveryDate,
          qty_liters: payload.qtyLiters,
          client_id: payload.clientId,
          contract_id: payload.contractId,
          subcontractor_id: payload.subcontractorId,
          vendor_code: payload.vendorCode,
          vendor_name: payload.vendorName,
          planned_m3: payload.plannedM3 ?? 0,
          delivered_m3: payload.deliveredM3 ?? payload.qtyLiters / 1000,
          trip_count: payload.tripCount ?? 1,
          waybill_no: payload.waybillNo,
          delivery_note_ref: payload.deliveryNoteRef,
          truck_plate: payload.truckPlate,
          driver_name: payload.driverName,
          frc_mg_l: payload.frcMgL,
          tanker_clean: payload.tankerClean ?? true,
          pod_signed: payload.podSigned ?? false,
          remarks: payload.remarks,
        })
          .then((saved) => {
            if (saved?.id) {
              updateActiveTenant((cur) => ({
                ...cur,
                deliveries: cur.deliveries.map((d) =>
                  d.facilityId === payload.facilityId && d.deliveryDate === payload.deliveryDate
                    ? { ...d, id: Number(saved.id) }
                    : d,
                ),
              }));
            }
          })
          .catch(() => { });
      }
    } catch (err) {
      setGateAlert(err instanceof Error ? err.message : 'Write operation blocked.');
    }
  }

  function handleImportDeliveries(payloads: Omit<DailyDelivery, 'id'>[]) {
    setGateAlert(null);
    enforceBillingGate();
    updateActiveTenant((cur) => {
      const next = [...cur.deliveries];
      let nextId = next.reduce((m, d) => Math.max(m, d.id), 100) + 1;
      for (const payload of payloads) {
        const existingIdx = next.findIndex(
          (d) => d.facilityId === payload.facilityId && d.deliveryDate === payload.deliveryDate,
        );
        if (existingIdx >= 0) {
          next[existingIdx] = { ...next[existingIdx], ...payload };
        } else {
          next.push({ id: nextId++, ...payload });
        }
      }
      return { ...cur, deliveries: next };
    });
  }

  function handleAmendDeliveryLocal(
    deliveryId: number,
    patch: Record<string, string | number | boolean>,
  ) {
    updateActiveTenant((cur) => ({
      ...cur,
      deliveries: cur.deliveries.map((d) => {
        if (d.id !== deliveryId) return d;
        const nextQty =
          patch.qty_liters !== undefined ? Number(patch.qty_liters) : d.qtyLiters;
        return {
          ...d,
          qtyLiters: Number.isFinite(nextQty) ? nextQty : d.qtyLiters,
          deliveredM3: Number.isFinite(nextQty)
            ? Math.round((nextQty / 1000) * 1000) / 1000
            : d.deliveredM3,
          waybillNo:
            patch.waybill_no !== undefined ? String(patch.waybill_no) : d.waybillNo,
          truckPlate:
            patch.truck_plate !== undefined ? String(patch.truck_plate) : d.truckPlate,
          driverName:
            patch.driver_name !== undefined ? String(patch.driver_name) : d.driverName,
          frcMgL:
            patch.frc_mg_l !== undefined
              ? patch.frc_mg_l === ''
                ? null
                : Number(patch.frc_mg_l)
              : d.frcMgL,
          status:
            patch.status !== undefined
              ? (String(patch.status) as DeliveryStatus)
              : d.status,
          podSigned:
            patch.pod_signed !== undefined ? Boolean(patch.pod_signed) : d.podSigned,
          remarks: patch.remarks !== undefined ? String(patch.remarks) : d.remarks,
          version: (d.version ?? 1) + 1,
        };
      }),
    }));
  }

  function handleSoftDeleteDeliveryLocal(deliveryId: number, reason: string) {
    const nowIso = new Date().toISOString();
    updateActiveTenant((cur) => ({
      ...cur,
      deliveries: cur.deliveries.map((d) =>
        d.id === deliveryId
          ? {
            ...d,
            deletedAt: nowIso,
            deletedBy: authSession?.email ?? activeRole,
            deleteReason: reason || 'Soft-deleted',
            version: (d.version ?? 1) + 1,
          }
          : d,
      ),
    }));
  }

  function handleRestoreDeliveryLocal(deliveryId: number) {
    updateActiveTenant((cur) => ({
      ...cur,
      deliveries: cur.deliveries.map((d) =>
        d.id === deliveryId
          ? {
            ...d,
            deletedAt: null,
            deletedBy: null,
            deleteReason: null,
            version: (d.version ?? 1) + 1,
          }
          : d,
      ),
    }));
  }

  function handleVerifyDelivery(deliveryId: number, status: DeliveryStatus, remarks?: string) {
    try {
      setGateAlert(null);
      enforceBillingGate();
      updateActiveTenant((cur) => ({
        ...cur,
        deliveries: cur.deliveries.map((d) =>
          d.id === deliveryId ? { ...d, status, remarks: remarks ?? d.remarks } : d,
        ),
      }));
      if (INITIAL_STRICT_AUTH && authSession) {
        const endpoint =
          activeRole === 'client_portal'
            ? `/api/client/deliveries/${deliveryId}/verify`
            : `/api/admin/deliveries/${deliveryId}/verify`;
        void persistTenantMutation(endpoint, 'PATCH', { status, remarks }).catch(() => { });
      }
    } catch (err) {
      setGateAlert(err instanceof Error ? err.message : 'Verification blocked.');
    }
  }

  function handleTogglePodSigned(deliveryId: number, podSigned: boolean) {
    try {
      setGateAlert(null);
      enforceBillingGate();
      const target = activeTenant!.deliveries.find((d) => d.id === deliveryId);
      updateActiveTenant((cur) => ({
        ...cur,
        deliveries: cur.deliveries.map((d) =>
          d.id === deliveryId ? { ...d, podSigned } : d,
        ),
      }));
      if (INITIAL_STRICT_AUTH && authSession && target) {
        const endpoint =
          activeRole === 'subcontractor_portal'
            ? '/api/subcontractor/deliveries'
            : '/api/admin/deliveries';
        void persistTenantMutation(endpoint, 'POST', {
          facility_id: target.facilityId,
          delivery_date: target.deliveryDate,
          qty_liters: target.qtyLiters,
          planned_m3: target.plannedM3 ?? 0,
          delivered_m3: target.deliveredM3 ?? target.qtyLiters / 1000,
          trip_count: target.tripCount ?? 1,
          pod_signed: podSigned,
          remarks: target.remarks,
        }).catch(() => { });
      }
    } catch (err) {
      setGateAlert(err instanceof Error ? err.message : 'PoD update blocked.');
    }
  }

  function handleAddFacility(facility: Omit<HealthFacility, 'id' | 'isActive'>) {
    setGateAlert(null);
    enforceBillingGate();
    const fallbackClient = activeTenant!.clients[0];
    const targetClientId = facility.clientId ?? fallbackClient?.clientId;
    const targetContract =
      activeTenant!.contracts.find((c) => c.contractId === facility.contractId) ??
      activeTenant!.contracts.find((c) => c.clientId === targetClientId);
    const tempId = activeTenant!.facilities.reduce((m, f) => Math.max(m, f.id), 0) + 1;

    updateActiveTenant((cur) => {
      const nextId = cur.facilities.reduce((m, f) => Math.max(m, f.id), 0) + 1;
      const newFacility: HealthFacility = {
        id: nextId,
        isActive: true,
        ...facility,
        clientId: targetClientId,
        contractId: targetContract?.contractId,
      };
      const defaultVendor =
        cur.subcontractors.find((s) => s.subcontractorId === selectedSubcontractorId) ??
        cur.subcontractors[0];
      const nextSubId = cur.subcontractorRates.reduce((m, r) => Math.max(m, r.id), 0) + 1;
      return {
        ...cur,
        facilities: [...cur.facilities, newFacility],
        subcontractorRates: [
          ...cur.subcontractorRates,
          {
            id: nextSubId,
            subcontractorId: defaultVendor?.subcontractorId ?? 'sub-default',
            subcontractorName: defaultVendor?.vendorName ?? 'Assigned Fleet',
            vendorCode: defaultVendor?.vendorCode,
            vendorName: defaultVendor?.vendorName,
            clientId: targetClientId,
            contractId: targetContract?.contractId,
            facilityId: nextId,
            costRateUsd: 0,
            rateType: 'per_m3',
            waterCostM3: 0.75,
            asphaltKmRate: 0.5,
            nonAsphaltKmRate: 0.58,
            pumpyKmRate: 0.72,
          },
        ],
      };
    });

    if (INITIAL_STRICT_AUTH && authSession) {
      const endpoint =
        activeRole === 'client_portal' ? '/api/client/facilities' : '/api/admin/facilities';
      const payload: Record<string, unknown> = {
        name: facility.name,
        hub_fo: facility.hubFo,
        hub_fo_other: facility.hubFoOther,
        destination: facility.destination,
        client_id: targetClientId,
        contract_id: targetContract?.contractId,
        lta_rate_id: facility.ltaRateId,
        monthly_liters: facility.monthlyLiters,
        duration_months: facility.durationMonths,
      };
      if (activeRole === 'vendor_admin') {
        payload.km_asphalt = facility.kmAsphalt;
        payload.km_non_asphalt = facility.kmNonAsphalt;
        payload.km_pumpy = facility.kmPumpy;
        payload.road_type_other = facility.roadTypeOther;
      }
      void persistTenantMutation<{ id?: number }>(endpoint, 'POST', payload)
        .then((saved) => {
          if (saved?.id) {
            updateActiveTenant((cur) => ({
              ...cur,
              facilities: cur.facilities.map((f) =>
                f.id === tempId ? { ...f, id: Number(saved.id) } : f,
              ),
            }));
          }
        })
        .catch(() => { });
    }
  }

  function handleGenerateClientInvoice(params: {
    periodStart: string;
    periodEnd: string;
    clientId?: string;
    contractId?: string;
    clientName: string;
    isCreditAdjustment: boolean;
    adjustmentReason?: string;
  }) {
    setGateAlert(null);
    enforceBillingGate();
    const matchedClient = activeTenant!.clients.find((c) => c.clientId === params.clientId);
    const matchedContract =
      activeTenant!.contracts.find((c) => c.contractId === params.contractId) ??
      (matchedClient
        ? activeTenant!.contracts.find((c) => c.clientId === matchedClient.clientId)
        : undefined);
    const created = generateClientInvoiceFromDeliveries({
      facilities: activeTenant!.facilities,
      deliveries: activeTenant!.deliveries,
      existingInvoices: activeTenant!.clientInvoices,
      periodStart: params.periodStart,
      periodEnd: params.periodEnd,
      clientId: params.clientId,
      contractId: matchedContract?.contractId,
      clientName: params.clientName || matchedClient?.clientName || 'Client',
      currency: matchedClient?.currency ?? 'USD',
      invoicePrefix: matchedClient
        ? `${activeTenant!.branding.invoicePrefixClient}${matchedClient.clientCode}-`
        : activeTenant!.branding.invoicePrefixClient,
      isCreditAdjustment: params.isCreditAdjustment,
      adjustmentReason: params.adjustmentReason,
    });
    updateActiveTenant((cur) => ({
      ...cur,
      clientInvoices: [created, ...cur.clientInvoices],
    }));
    if (INITIAL_STRICT_AUTH && authSession) {
      void persistTenantMutation<{ id?: string; invoice_no?: string }>('/api/admin/client-invoices', 'POST', {
        period_start: params.periodStart,
        period_end: params.periodEnd,
        client_id: params.clientId,
        contract_id: matchedContract?.contractId,
        client_name: params.clientName || matchedClient?.clientName || 'Client',
        currency: matchedClient?.currency ?? 'USD',
        is_credit_adjustment: params.isCreditAdjustment,
        adjustment_reason: params.adjustmentReason,
      })
        .then((saved) => {
          if (saved?.id) {
            updateActiveTenant((cur) => ({
              ...cur,
              clientInvoices: cur.clientInvoices.map((inv) =>
                inv.id === created.id
                  ? { ...inv, id: String(saved.id), invoiceNo: saved.invoice_no ? String(saved.invoice_no) : inv.invoiceNo }
                  : inv,
              ),
            }));
          }
        })
        .catch(() => { });
    }
  }

  function handleUpdateClientInvoiceStatus(invoiceId: string, status: 'issued' | 'void') {
    setGateAlert(null);
    enforceBillingGate();
    updateActiveTenant((cur) => ({
      ...cur,
      clientInvoices: cur.clientInvoices.map((inv) =>
        inv.id === invoiceId ? { ...inv, status } : inv,
      ),
    }));
    if (INITIAL_STRICT_AUTH && authSession) {
      void persistTenantMutation(
        `/api/admin/client-invoices/${encodeURIComponent(invoiceId)}/${status === 'issued' ? 'issue' : 'void'}`,
        'PATCH',
      ).catch(() => { });
    }
  }

  function handleSubmitSubInvoice(params: {
    periodStart: string;
    periodEnd: string;
    subcontractorId?: string;
    clientId?: string;
    retentionUsd?: number;
    penaltiesUsd?: number;
    advancesUsd?: number;
    waybillBundleRef?: string;
  }) {
    setGateAlert(null);
    enforceBillingGate();
    const targetVendor =
      activeTenant!.subcontractors.find((s) => s.subcontractorId === params.subcontractorId) ??
      activeTenant!.subcontractors.find((s) => s.subcontractorId === selectedSubcontractorId) ??
      activeTenant!.subcontractors[0];
    const targetClientId =
      params.clientId && params.clientId !== 'all' ? params.clientId : undefined;
    const matchedContract = targetClientId
      ? activeTenant!.contracts.find((c) => c.clientId === targetClientId)
      : undefined;
    const created = generateSubcontractorInvoiceFromDeliveries({
      facilities: activeTenant!.facilities,
      deliveries: activeTenant!.deliveries,
      subcontractorRates: activeTenant!.subcontractorRates,
      existingInvoices: activeTenant!.subcontractorInvoices,
      subcontractorId: targetVendor?.subcontractorId ?? 'sub-default',
      subcontractorName: targetVendor?.vendorName ?? 'Assigned Fleet',
      vendorCode: targetVendor?.vendorCode,
      vendorName: targetVendor?.vendorName,
      clientId: targetClientId,
      contractId: matchedContract?.contractId,
      periodStart: params.periodStart,
      periodEnd: params.periodEnd,
      invoicePrefix: targetVendor
        ? `${activeTenant!.branding.invoicePrefixSub}${targetVendor.vendorCode}-`
        : activeTenant!.branding.invoicePrefixSub,
      retentionUsd: params.retentionUsd,
      penaltiesUsd: params.penaltiesUsd,
      advancesUsd: params.advancesUsd,
      strictPodSigned: true,
      waybillBundleRef: params.waybillBundleRef,
    });
    updateActiveTenant((cur) => ({
      ...cur,
      subcontractorInvoices: [created, ...cur.subcontractorInvoices],
    }));
    if (INITIAL_STRICT_AUTH && authSession && activeRole === 'subcontractor_portal') {
      void persistTenantMutation<{ id?: string }>('/api/subcontractor/invoices', 'POST', {
        period_start: params.periodStart,
        period_end: params.periodEnd,
        client_id: targetClientId,
        contract_id: matchedContract?.contractId,
        retention_usd: params.retentionUsd ?? 0,
        penalties_usd: params.penaltiesUsd ?? 0,
        advances_usd: params.advancesUsd ?? 0,
        waybill_bundle_ref: params.waybillBundleRef,
      })
        .then((saved) => {
          if (saved?.id) {
            updateActiveTenant((cur) => ({
              ...cur,
              subcontractorInvoices: cur.subcontractorInvoices.map((inv) =>
                inv.id === created.id ? { ...inv, id: String(saved.id) } : inv,
              ),
            }));
          }
        })
        .catch(() => { });
    }
    return created;
  }

  function handleReviewSubInvoice(invoiceId: string, decision: 'approved' | 'rejected') {
    setGateAlert(null);
    enforceBillingGate();
    updateActiveTenant((cur) => ({
      ...cur,
      subcontractorInvoices: cur.subcontractorInvoices.map((inv) =>
        inv.id === invoiceId ? { ...inv, status: decision } : inv,
      ),
    }));
    if (INITIAL_STRICT_AUTH && authSession) {
      void persistTenantMutation(
        `/api/admin/subcontractor-invoices/${encodeURIComponent(invoiceId)}/review`,
        'PATCH',
        { decision },
      ).catch(() => { });
    }
  }

  function handleRecordPayment(
    params: PaymentSubmitPayload & {
      invoiceType: 'client' | 'subcontractor';
      invoiceId: string;
      invoiceNo: string;
    },
  ) {
    setGateAlert(null);
    enforceBillingGate();
    validatePaymentInput({
      amountUsd: params.amountUsd,
      paymentMethod: params.paymentMethod,
      paymentMethodOther: params.paymentMethodOther,
    });

    const isConfirmed = activeRole === 'vendor_admin' && params.autoConfirm;
    const newPayment: InvoicePayment = {
      id: `pay-${Date.now()}`,
      invoiceType: params.invoiceType,
      invoiceId: params.invoiceId,
      invoiceNo: params.invoiceNo,
      amountUsd: params.amountUsd,
      currency: params.currency,
      amountOriginal: params.amountOriginal,
      fxRegime: params.fxRegime,
      fxRateToUsd: params.fxRateToUsd,
      amountUsdEquivalent: params.amountUsdEquivalent,
      paymentMethod: params.paymentMethod,
      paymentMethodOther: params.paymentMethodOther,
      walletProvider: params.walletProvider,
      senderName: params.senderName,
      senderPhoneOrWalletId: params.senderPhoneOrWalletId,
      transferRef: params.transferRef,
      exchangeOffice: params.exchangeOffice,
      referenceNo: params.referenceNo,
      receiptName: params.receiptName,
      receiptAttachmentRef: params.receiptAttachmentRef,
      paidAt: new Date().toISOString().slice(0, 10),
      status: isConfirmed ? 'confirmed' : 'pending',
      notes: params.notes,
    };

    updateActiveTenant((cur) => {
      const nextClientInvoices =
        isConfirmed && params.invoiceType === 'client'
          ? cur.clientInvoices.map((inv) =>
            inv.id === params.invoiceId
              ? applyConfirmedPaymentToClientInvoice(inv, params.amountUsd)
              : inv,
          )
          : cur.clientInvoices;

      const nextSubInvoices =
        isConfirmed && params.invoiceType === 'subcontractor'
          ? cur.subcontractorInvoices.map((inv) =>
            inv.id === params.invoiceId
              ? applyConfirmedPaymentToSubInvoice(inv, params.amountUsd)
              : inv,
          )
          : cur.subcontractorInvoices;

      return {
        ...cur,
        clientInvoices: nextClientInvoices,
        subcontractorInvoices: nextSubInvoices,
        payments: [newPayment, ...cur.payments],
      };
    });

    if (INITIAL_STRICT_AUTH && authSession) {
      const endpoint =
        activeRole === 'client_portal' ? '/api/client/payments' : '/api/admin/payments';
      void persistTenantMutation<{ id?: string }>(endpoint, 'POST', {
        invoice_type: params.invoiceType,
        invoice_id: params.invoiceId,
        amount_usd: params.amountUsd,
        currency: params.currency,
        fx_regime: params.fxRegime,
        amount_original: params.amountOriginal,
        payment_method: params.paymentMethod,
        payment_method_other: params.paymentMethodOther,
        wallet_provider: params.walletProvider,
        sender_name: params.senderName,
        sender_phone_or_wallet_id: params.senderPhoneOrWalletId,
        transfer_ref: params.transferRef || params.referenceNo,
        exchange_office: params.exchangeOffice,
        reference_no: params.referenceNo,
        receipt_attachment_ref: params.receiptAttachmentRef,
        receipt_mime: params.receiptMime,
        receipt_size_bytes: params.receiptSizeBytes,
        confirm_duplicate_ref: params.confirmDuplicateRef ?? false,
        auto_confirm: Boolean(isConfirmed),
        notes: params.notes,
      })
        .then((saved) => {
          if (saved?.id) {
            updateActiveTenant((cur) => ({
              ...cur,
              payments: cur.payments.map((p) =>
                p.id === newPayment.id ? { ...p, id: String(saved.id) } : p,
              ),
            }));
          }
        })
        .catch(() => { });
    }
  }

  function handleDecidePayment(paymentId: string, decision: 'confirmed' | 'rejected') {
    try {
      setGateAlert(null);
      enforceBillingGate();
      updateActiveTenant((cur) => {
        const target = cur.payments.find((p) => p.id === paymentId);
        if (!target || target.status !== 'pending') return cur;

        const nextPayments = cur.payments.map((p) =>
          p.id === paymentId ? { ...p, status: decision } : p,
        );

        if (decision !== 'confirmed') {
          return { ...cur, payments: nextPayments };
        }

        const nextClientInvoices =
          target.invoiceType === 'client'
            ? cur.clientInvoices.map((inv) =>
              inv.id === target.invoiceId
                ? applyConfirmedPaymentToClientInvoice(inv, target.amountUsd)
                : inv,
            )
            : cur.clientInvoices;

        const nextSubInvoices =
          target.invoiceType === 'subcontractor'
            ? cur.subcontractorInvoices.map((inv) =>
              inv.id === target.invoiceId
                ? applyConfirmedPaymentToSubInvoice(inv, target.amountUsd)
                : inv,
            )
            : cur.subcontractorInvoices;

        return {
          ...cur,
          clientInvoices: nextClientInvoices,
          subcontractorInvoices: nextSubInvoices,
          payments: nextPayments,
        };
      });
      if (INITIAL_STRICT_AUTH && authSession) {
        void persistTenantMutation(
          `/api/admin/payments/${encodeURIComponent(paymentId)}/decision`,
          'PATCH',
          { decision },
        ).catch(() => { });
      }
    } catch (err) {
      setGateAlert(err instanceof Error ? err.message : 'Payment confirmation blocked.');
    }
  }

  async function handleSaveBranding(updated: TenantBranding) {
    setGateAlert(null);
    enforceBillingGate();
    if (INITIAL_STRICT_AUTH && authSession) {
      await persistTenantMutation('/api/admin/branding', 'PUT', {
        display_name: updated.displayName,
        logo_url: updated.logoUrl || null,
        favicon_url: updated.faviconUrl || null,
        primary_color: updated.primaryColor,
        secondary_color: updated.secondaryColor,
        accent_color: updated.accentColor,
        dark_mode_default: updated.darkModeDefault ?? true,
        invoice_prefix_client: updated.invoicePrefixClient,
        invoice_prefix_sub: updated.invoicePrefixSub,
        tax_id: updated.taxId || null,
        bank_details_json: updated.bankDetails,
        footer_text: updated.footerText || null,
        support_email: updated.supportEmail || null,
        support_phone: updated.supportPhone || null,
      });
    }
    applyBrandingObject(updated);
    setBrandContext({
      brandName: updated.displayName,
      logoUrl: updated.logoUrl,
      primaryColor: updated.primaryColor,
      accentColor: updated.accentColor,
    });
    updateActiveTenant((cur) => ({
      ...cur,
      info: {
        ...cur.info,
        orgName: updated.displayName,
        logoUrl: updated.logoUrl,
        faviconUrl: updated.faviconUrl,
        colors: {
          primary: updated.primaryColor,
          secondary: updated.secondaryColor,
          accent: updated.accentColor,
        },
      },
      branding: updated,
    }));
  }

  async function handleSubmitPlatformPayment(data: PaymentSubmitPayload) {
    validatePaymentInput({
      amountUsd: data.amountUsd,
      paymentMethod: data.paymentMethod,
      paymentMethodOther: data.paymentMethodOther,
    });
    let createdServerId: string | undefined;
    if (INITIAL_STRICT_AUTH && authSession) {
      const idemKey = createIdempotencyKey('billing-pay');
      const res = await fetch('/api/billing/payments', {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'X-Requested-With': 'XMLHttpRequest',
          'Idempotency-Key': idemKey,
        },
        body: JSON.stringify({
          amount_usd: data.amountUsd,
          currency: data.currency,
          fx_regime: data.fxRegime,
          amount_original: data.amountOriginal,
          payment_method: data.paymentMethod,
          payment_method_other: data.paymentMethodOther,
          wallet_provider: data.walletProvider,
          sender_name: data.senderName,
          sender_phone_or_wallet_id: data.senderPhoneOrWalletId,
          transfer_ref: data.transferRef || data.referenceNo,
          exchange_office: data.exchangeOffice,
          payment_ref: data.referenceNo,
          receipt_attachment_ref: data.receiptAttachmentRef,
          receipt_mime: data.receiptMime,
          receipt_size_bytes: data.receiptSizeBytes,
          confirm_duplicate_ref: data.confirmDuplicateRef ?? false,
          notes: data.notes || (data.receiptName ? `Receipt: ${data.receiptName}` : undefined),
        }),
        signal: AbortSignal.timeout(15000),
      });
      if (!res.ok) {
        const errBody = (await res.json().catch(() => ({}))) as { detail?: string; request_id?: string };
        const reqId = res.headers.get('x-request-id') || errBody.request_id || undefined;
        if (res.status === 401) {
          emitSessionExpired({ scope: 'tenant' });
        }
        throw new Error(formatApiError(res.status, errBody.detail, reqId));
      }
      const okJson = (await res.json().catch(() => ({}))) as { id?: string };
      createdServerId = okJson.id;
    }
    updateActiveTenant((cur) => ({
      ...cur,
      platformPayments: [
        {
          id: createdServerId || `pp-${Date.now()}`,
          amountUsd: data.amountUsd,
          currency: data.currency,
          amountOriginal: data.amountOriginal,
          fxRegime: data.fxRegime,
          fxRateToUsd: data.fxRateToUsd,
          amountUsdEquivalent: data.amountUsdEquivalent,
          paymentMethod: data.paymentMethod,
          paymentMethodOther: data.paymentMethodOther,
          walletProvider: data.walletProvider,
          senderName: data.senderName,
          senderPhoneOrWalletId: data.senderPhoneOrWalletId,
          transferRef: data.transferRef || data.referenceNo,
          exchangeOffice: data.exchangeOffice,
          paymentRef: data.referenceNo,
          receiptName: data.receiptName,
          receiptAttachmentRef: data.receiptAttachmentRef,
          status: 'pending',
          createdAt: new Date().toISOString().slice(0, 10),
        },
        ...cur.platformPayments,
      ],
    }));
  }

  // ---------------------------------------------------------------------------
  // 5-Portal Zero-Knowledge Workflow Handlers
  // ---------------------------------------------------------------------------
  const boundClientId =
    selectedClientId !== 'all'
      ? selectedClientId
      : activeTenant.clients[0]?.clientId ?? '';
  const boundSubcontractorId =
    selectedSubcontractorId !== 'all'
      ? selectedSubcontractorId
      : activeTenant.subcontractors[1]?.subcontractorId ??
      activeTenant.subcontractors[0]?.subcontractorId ??
      '';
  const boundSourceId = selectedSourceId || activeTenant.waterSources?.[0]?.id || '';
  const boundBeneficiaryId =
    selectedBeneficiaryId || activeTenant.facilities[0]?.id || 0;

  async function handleCreatePortalUser(payload: {
    role: WtsPortalRole;
    fullName: string;
    email: string;
    orgName: string;
    password?: string;
    generateTempPassword?: boolean;
    mustChangePassword?: boolean;
    requireMfa?: boolean;
    clientId?: string;
    subcontractorId?: string;
    sourceId?: string;
    beneficiaryId?: number;
  }): Promise<{ ok: boolean; user?: TenantUser; temporaryPassword?: string; error?: string }> {
    const actorClient = activeRole === 'client_portal' ? boundClientId : undefined;
    if (!canProvisionPortalRole(activeRole!, actorClient, payload.role, payload.clientId)) {
      updateActiveTenant((cur) => ({
        ...cur,
        accessAuditLogs: [
          createAuditEntry({
            tenantId: cur.info.tenantId ?? cur.info.slug ?? 'tenant',
            actorRole: activeRole!,
            action: 'user.create',
            resourceType: 'user',
            targetRole: payload.role,
            outcome: 'denied',
            reason: 'Role provisioning hierarchy check failed.',
          }),
          ...(cur.accessAuditLogs ?? []),
        ],
      }));
      return { ok: false, error: localizeAuthError(403, undefined, locale) };
    }

    if (INITIAL_STRICT_AUTH && authSession) {
      try {
        const saved = await persistTenantMutation<Record<string, unknown>>('/api/users', 'POST', {
          role: payload.role,
          full_name: payload.fullName,
          email: payload.email,
          org_name: payload.orgName,
          password: payload.password || undefined,
          generate_temp_password: payload.generateTempPassword ?? !payload.password,
          must_change_password: payload.mustChangePassword ?? true,
          require_mfa: Boolean(payload.requireMfa),
          client_id: payload.clientId || undefined,
          subcontractor_id: payload.subcontractorId || undefined,
          source_id: payload.sourceId || undefined,
          beneficiary_id: payload.beneficiaryId,
        });
        if (saved) {
          const mapped = mapBackendUser(saved, activeTenant!.branding.displayName);
          updateActiveTenant((cur) => ({
            ...cur,
            users: applyUpdatedUserToList(cur.users ?? [], mapped),
          }));
          notifyWorkspaceMutated(['users'], 'App.handleCreatePortalUser');
          return {
            ok: true,
            user: mapped,
            temporaryPassword: saved.temporary_password ? String(saved.temporary_password) : undefined,
          };
        }
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : localizeAuthError(500, undefined, locale),
        };
      }
    }

    const createdLocal: TenantUser = {
      id: `usr-${Date.now()}`,
      email: payload.email,
      fullName: payload.fullName,
      role: payload.role,
      orgName: payload.orgName,
      clientId: payload.clientId,
      subcontractorId: payload.subcontractorId,
      sourceId: payload.sourceId,
      beneficiaryId: payload.beneficiaryId,
      isActive: true,
      status: 'active',
      mustChangePassword: payload.mustChangePassword ?? true,
      requireMfa: Boolean(payload.requireMfa),
      sessionVersion: 1,
      createdAt: new Date().toISOString(),
    };
    updateActiveTenant((cur) => ({
      ...cur,
      users: [createdLocal, ...(cur.users ?? [])],
      accessAuditLogs: [
        createAuditEntry({
          tenantId: cur.info.tenantId ?? cur.info.slug ?? 'tenant',
          actorRole: activeRole!,
          action: 'user.create',
          resourceType: 'user',
          resourceId: createdLocal.id,
          targetRole: payload.role,
          outcome: 'allowed',
          reason: `Provisioned ${payload.email}`,
        }),
        ...(cur.accessAuditLogs ?? []),
      ],
    }));
    return { ok: true, user: createdLocal };
  }

  async function handleUpdatePortalUserRoleScope(
    userId: string,
    payload: {
      fullName?: string;
      orgName?: string;
      role: WtsPortalRole;
      clientId?: string | null;
      subcontractorId?: string | null;
      sourceId?: string | null;
      beneficiaryId?: number | null;
      requireMfa?: boolean;
    },
  ): Promise<{ ok: boolean; user?: TenantUser; error?: string }> {
    if (INITIAL_STRICT_AUTH && authSession) {
      try {
        const res = await persistTenantMutation<{ user?: Record<string, unknown> }>(
          `/api/users/${encodeURIComponent(userId)}`,
          'PATCH',
          {
            full_name: payload.fullName,
            org_name: payload.orgName,
            role: payload.role,
            client_id: payload.clientId ?? null,
            subcontractor_id: payload.subcontractorId ?? null,
            source_id: payload.sourceId ?? null,
            beneficiary_id: payload.beneficiaryId ?? null,
            require_mfa: payload.requireMfa,
          },
        );
        if (res?.user) {
          const mapped = mapBackendUser(res.user, activeTenant!.branding.displayName);
          updateActiveTenant((cur) => ({
            ...cur,
            users: applyUpdatedUserToList(cur.users ?? [], mapped),
          }));
          notifyWorkspaceMutated(['users'], 'App.handleUpdatePortalUserRoleScope');
          return { ok: true, user: mapped };
        }
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : t('feedback.error') };
      }
    }
    updateActiveTenant((cur) => ({
      ...cur,
      users: (cur.users ?? []).map((u) =>
        u.id === userId
          ? {
            ...u,
            fullName: payload.fullName ?? u.fullName,
            orgName: payload.orgName ?? u.orgName,
            role: payload.role,
            clientId: payload.clientId ?? undefined,
            subcontractorId: payload.subcontractorId ?? undefined,
            sourceId: payload.sourceId ?? undefined,
            beneficiaryId: payload.beneficiaryId ?? undefined,
            requireMfa: payload.requireMfa ?? u.requireMfa,
          }
          : u,
      ),
    }));
    return { ok: true };
  }

  async function handleUpdatePortalUserStatus(
    userId: string,
    status: 'active' | 'suspended' | 'deactivated',
  ): Promise<{ ok: boolean; user?: TenantUser; error?: string }> {
    if (INITIAL_STRICT_AUTH && authSession) {
      try {
        const res = await persistTenantMutation<{ user?: Record<string, unknown> }>(
          `/api/users/${encodeURIComponent(userId)}/status`,
          'PATCH',
          { status },
        );
        if (res?.user) {
          const mapped = mapBackendUser(res.user, activeTenant!.branding.displayName);
          updateActiveTenant((cur) => ({
            ...cur,
            users: applyUpdatedUserToList(cur.users ?? [], mapped),
          }));
          notifyWorkspaceMutated(['users'], 'App.handleUpdatePortalUserStatus');
          return { ok: true, user: mapped };
        }
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : t('feedback.error') };
      }
    }
    updateActiveTenant((cur) => ({
      ...cur,
      users: (cur.users ?? []).map((u) =>
        u.id === userId ? { ...u, status, isActive: status === 'active' } : u,
      ),
    }));
    return { ok: true };
  }

  async function handleResetPortalUserPassword(
    userId: string,
  ): Promise<{ ok: boolean; temporaryPassword?: string; error?: string }> {
    if (INITIAL_STRICT_AUTH && authSession) {
      try {
        const res = await persistTenantMutation<{
          temporary_password?: string;
          user?: Record<string, unknown>;
        }>(`/api/users/${encodeURIComponent(userId)}/reset-password`, 'POST', {
          must_change_password: true,
        });
        if (res?.user) {
          const mapped = mapBackendUser(res.user, activeTenant!.branding.displayName);
          updateActiveTenant((cur) => ({
            ...cur,
            users: applyUpdatedUserToList(cur.users ?? [], mapped),
          }));
        }
        return { ok: true, temporaryPassword: res?.temporary_password };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : t('feedback.error') };
      }
    }
    return { ok: true, temporaryPassword: 'TempReset!2026#' };
  }

  async function handleUpdatePortalUserMfa(
    userId: string,
    action: 'require' | 'optional' | 'reset',
  ): Promise<{ ok: boolean; user?: TenantUser; error?: string }> {
    if (INITIAL_STRICT_AUTH && authSession) {
      try {
        const res = await persistTenantMutation<{ user?: Record<string, unknown> }>(
          `/api/users/${encodeURIComponent(userId)}/mfa`,
          'POST',
          { action },
        );
        if (res?.user) {
          const mapped = mapBackendUser(res.user, activeTenant!.branding.displayName);
          updateActiveTenant((cur) => ({
            ...cur,
            users: applyUpdatedUserToList(cur.users ?? [], mapped),
          }));
          return { ok: true, user: mapped };
        }
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : t('feedback.error') };
      }
    }
    updateActiveTenant((cur) => ({
      ...cur,
      users: (cur.users ?? []).map((u) =>
        u.id === userId
          ? {
            ...u,
            requireMfa: action === 'require' ? true : action === 'optional' ? false : u.requireMfa,
            mfaEnabled: action === 'reset' ? false : u.mfaEnabled,
          }
          : u,
      ),
    }));
    return { ok: true };
  }

  async function handleRevokePortalUserSessions(
    userId: string,
  ): Promise<{ ok: boolean; sessionVersion?: number; error?: string }> {
    if (INITIAL_STRICT_AUTH && authSession) {
      try {
        const res = await persistTenantMutation<{
          session_version?: number;
          user?: Record<string, unknown>;
        }>(`/api/users/${encodeURIComponent(userId)}/revoke-sessions`, 'POST', {});
        if (res?.user) {
          const mapped = mapBackendUser(res.user, activeTenant!.branding.displayName);
          updateActiveTenant((cur) => ({
            ...cur,
            users: applyUpdatedUserToList(cur.users ?? [], mapped),
          }));
        }
        return { ok: true, sessionVersion: res?.session_version };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : t('feedback.error') };
      }
    }
    return { ok: true };
  }

  async function handleFetchPortalUserAuditLogs(
    userId: string,
  ): Promise<{ ok: boolean; logs?: AccessAuditLog[]; error?: string }> {
    if (INITIAL_STRICT_AUTH && authSession) {
      try {
        const res = await fetch(`/api/users/${encodeURIComponent(userId)}/audit-logs`, {
          credentials: 'include',
          headers: { Accept: 'application/json' },
          signal: AbortSignal.timeout(10000),
        });
        if (!res.ok) {
          const body = (await res.json().catch(() => ({}))) as { detail?: string };
          return { ok: false, error: localizeAuthError(res.status, body.detail, locale) };
        }
        const data = (await res.json()) as { logs?: Array<Record<string, unknown>> };
        return { ok: true, logs: (data.logs ?? []).map(mapBackendAuditLog) };
      } catch {
        return { ok: false, error: t('feedback.error') };
      }
    }
    return {
      ok: true,
      logs: (activeTenant?.accessAuditLogs ?? []).filter(
        (l) => l.resourceId === userId || l.actorUserId === userId,
      ),
    };
  }

  async function handleToggleUserActive(userId: string) {
    const existing = (activeTenant?.users ?? []).find((u) => u.id === userId);
    const nextStatus = existing?.isActive ? 'suspended' : 'active';
    await handleUpdatePortalUserStatus(userId, nextStatus);
  }

  function handleSubmitLabTest(payload: {
    sourceId: string;
    testType: WaterQualityTestType;
    ph: number;
    turbidityNtu: number;
    frcMgL: number;
    tds: number;
    fecalColiformCfu: number;
    labName: string;
    certificateRef: string;
    expiresAt: string;
  }): { ok: boolean; error?: string } {
    const clientTarget = activeTenant!.clients[0]?.clientId ?? '';
    const tempLabId = `wqt-${Date.now()}`;
    updateActiveTenant((cur) => ({
      ...cur,
      waterQualityTests: [
        {
          id: tempLabId,
          sourceId: payload.sourceId,
          clientId: clientTarget,
          contractId: cur.contracts[0]?.contractId,
          testType: payload.testType,
          ph: payload.ph,
          turbidityNtu: payload.turbidityNtu,
          frcMgL: payload.frcMgL,
          tds: payload.tds,
          fecalColiformCfu: payload.fecalColiformCfu,
          labName: payload.labName,
          certificateRef: payload.certificateRef,
          clientApprovalStatus: 'pending',
          expiresAt: payload.expiresAt,
          createdAt: new Date().toISOString(),
        },
        ...(cur.waterQualityTests ?? []),
      ],
      waterSources: (cur.waterSources ?? []).map((s) =>
        s.id === payload.sourceId ? { ...s, approvalStatus: 'pending_client_approval' } : s,
      ),
    }));
    if (INITIAL_STRICT_AUTH && authSession) {
      void persistTenantMutation<{ id?: string }>('/api/water-quality-tests', 'POST', {
        source_id: payload.sourceId,
        client_id: clientTarget,
        contract_id: activeTenant!.contracts[0]?.contractId,
        test_type: payload.testType,
        ph: payload.ph,
        turbidity_ntu: payload.turbidityNtu,
        frc_mg_l: payload.frcMgL,
        tds: payload.tds,
        fecal_coliform_cfu: payload.fecalColiformCfu,
        lab_name: payload.labName,
        certificate_ref: payload.certificateRef,
        expires_at: payload.expiresAt,
      })
        .then((saved) => {
          if (saved?.id) {
            updateActiveTenant((cur) => ({
              ...cur,
              waterQualityTests: (cur.waterQualityTests ?? []).map((t) =>
                t.id === tempLabId ? { ...t, id: String(saved.id) } : t,
              ),
            }));
          }
        })
        .catch(() => { });
    }
    return { ok: true };
  }

  function handleReviewLabTest(payload: {
    testId: string;
    decision: 'approved' | 'rejected';
  }): { ok: boolean; error?: string } {
    const test = (activeTenant!.waterQualityTests ?? []).find((t) => t.id === payload.testId);
    if (!test) return { ok: false, error: 'Certificate not found.' };
    if (payload.decision === 'approved') {
      const bounds = checkWaterQualityTestBounds({
        ph: test.ph,
        turbidityNtu: test.turbidityNtu,
        frcMgL: test.frcMgL,
        fecalColiformCfu: test.fecalColiformCfu,
      });
      if (!bounds.allowed) {
        return { ok: false, error: bounds.reasons.join(' ') };
      }
    }
    updateActiveTenant((cur) => ({
      ...cur,
      waterQualityTests: (cur.waterQualityTests ?? []).map((t) =>
        t.id === payload.testId
          ? {
            ...t,
            clientApprovalStatus: payload.decision,
            clientApprovedAt: new Date().toISOString(),
          }
          : t,
      ),
      waterSources: (cur.waterSources ?? []).map((s) =>
        s.id === test.sourceId
          ? { ...s, approvalStatus: payload.decision === 'approved' ? 'approved' : 'rejected' }
          : s,
      ),
      accessAuditLogs: [
        createAuditEntry({
          tenantId: cur.info.tenantId ?? cur.info.slug ?? 'tenant',
          actorRole: activeRole!,
          action: `water_test.${payload.decision}`,
          resourceType: 'water_quality_test',
          resourceId: payload.testId,
          outcome: 'allowed',
        }),
        ...(cur.accessAuditLogs ?? []),
      ],
    }));
    if (INITIAL_STRICT_AUTH && authSession) {
      void persistTenantMutation(
        `/api/water-quality-tests/${encodeURIComponent(payload.testId)}/review`,
        'POST',
        { decision: payload.decision },
      ).catch(() => { });
    }
    return { ok: true };
  }

  function handleAddTanker(payload: {
    subcontractorId: string;
    plateNo: string;
    internalCode: string;
    capacityM3: number;
    tankMaterial: string;
    isBackupFleet: boolean;
    quarterlyF01Status: TankerF01Status;
    quarterlyF01Due: string;
    nextSterilizationDue: string;
  }): { ok: boolean; error?: string } {
    const tempTankerId = `tnk-${Date.now()}`;
    updateActiveTenant((cur) => ({
      ...cur,
      fleetTankers: [
        {
          id: tempTankerId,
          subcontractorId: payload.subcontractorId,
          plateNo: payload.plateNo,
          internalCode: payload.internalCode || undefined,
          capacityM3: payload.capacityM3,
          tankMaterial: payload.tankMaterial,
          isBackupFleet: payload.isBackupFleet,
          quarterlyF01Status: payload.quarterlyF01Status,
          quarterlyF01Due: payload.quarterlyF01Due,
          nextSterilizationDue: payload.nextSterilizationDue,
          active: true,
          createdAt: new Date().toISOString(),
        },
        ...(cur.fleetTankers ?? []),
      ],
    }));
    if (INITIAL_STRICT_AUTH && authSession) {
      void persistTenantMutation<{ id?: string }>('/api/fleet-tankers', 'POST', {
        subcontractor_id: payload.subcontractorId,
        plate_no: payload.plateNo,
        internal_code: payload.internalCode || undefined,
        capacity_m3: payload.capacityM3,
        tank_material: payload.tankMaterial,
        is_backup_fleet: payload.isBackupFleet,
        quarterly_f01_status: payload.quarterlyF01Status,
        quarterly_f01_due: payload.quarterlyF01Due,
        next_sterilization_due: payload.nextSterilizationDue,
      })
        .then((saved) => {
          if (saved?.id) {
            updateActiveTenant((cur) => ({
              ...cur,
              fleetTankers: (cur.fleetTankers ?? []).map((k) =>
                k.id === tempTankerId ? { ...k, id: String(saved.id) } : k,
              ),
            }));
          }
        })
        .catch(() => { });
    }
    return { ok: true };
  }

  function handleSubmitF04F05Proof(payload: {
    tripId: string;
    f04Ok: boolean;
    volumeLoadedL: number;
    chlorineMethod: ChlorineProductKey;
    chlorineDosageG: number;
    contactTimeMinutes: number;
    sourceFrcMgL: number;
    sourceTurbidityNtu: number;
    topHatchSealId: string;
    dischargeValveSealId: string;
    submitDeliveryProof: boolean;
  }): { ok: boolean; error?: string } {
    updateActiveTenant((cur) => ({
      ...cur,
      dispatchTrips: (cur.dispatchTrips ?? []).map((t) =>
        t.id === payload.tripId
          ? {
            ...t,
            f04Ok: payload.f04Ok,
            f04CheckedAt: new Date().toISOString(),
            volumeLoadedL: payload.volumeLoadedL,
            chlorineMethod: payload.chlorineMethod,
            chlorineDosageG: payload.chlorineDosageG,
            contactTimeMinutes: payload.contactTimeMinutes,
            sourceFrcMgL: payload.sourceFrcMgL,
            sourceTurbidityNtu: payload.sourceTurbidityNtu,
            topHatchSealId: payload.topHatchSealId,
            dischargeValveSealId: payload.dischargeValveSealId,
            departedAt: t.departedAt ?? new Date().toISOString(),
            arrivedAt: payload.submitDeliveryProof ? new Date().toISOString() : t.arrivedAt,
            status: payload.submitDeliveryProof ? 'delivered_pending_beneficiary' : 'in_transit',
          }
          : t,
      ),
    }));
    if (INITIAL_STRICT_AUTH && authSession) {
      void persistTenantMutation(
        `/api/dispatch-trips/${encodeURIComponent(payload.tripId)}/f04-f05`,
        'POST',
        {
          f04_ok: payload.f04Ok,
          volume_loaded_l: payload.volumeLoadedL,
          chlorine_method: payload.chlorineMethod,
          chlorine_dosage_g: payload.chlorineDosageG,
          contact_time_minutes: payload.contactTimeMinutes,
          source_frc_mg_l: payload.sourceFrcMgL,
          source_turbidity_ntu: payload.sourceTurbidityNtu,
          top_hatch_seal_id: payload.topHatchSealId,
          discharge_valve_seal_id: payload.dischargeValveSealId,
        },
      ).catch(() => { });
    }
    return { ok: true };
  }

  function handleDispatchTrip(payload: {
    clientId: string;
    contractId: string;
    beneficiaryId: number;
    sourceId: string;
    subcontractorId: string;
    tankerId: string;
    driverName: string;
    volumeLoadedL: number;
  }): { ok: boolean; error?: string } {
    const src = (activeTenant!.waterSources ?? []).find((s) => s.id === payload.sourceId);
    const tnk = (activeTenant!.fleetTankers ?? []).find((k) => k.id === payload.tankerId);
    const srcGate = checkSourceApprovalGate(
      src,
      activeTenant!.waterQualityTests ?? [],
      payload.clientId,
    );
    if (!srcGate.allowed) return { ok: false, error: srcGate.reasons.join(' ') };
    const tnkGate = checkTankerReadinessGate(tnk);
    if (!tnkGate.allowed) return { ok: false, error: tnkGate.reasons.join(' ') };

    const seq = String((activeTenant!.dispatchTrips?.length ?? 0) + 1005);
    const newTrip: DispatchTrip = {
      id: `trp-${Date.now()}`,
      waybillNo: `WB-26-${seq}`,
      clientWaybillRef: `CWB-26-${seq}`,
      subJobRef: `JOB-26-${seq}`,
      sourceId: payload.sourceId,
      subcontractorId: payload.subcontractorId,
      tankerId: payload.tankerId,
      beneficiaryId: payload.beneficiaryId,
      clientId: payload.clientId,
      contractId: payload.contractId,
      driverName: payload.driverName,
      f04Ok: true,
      volumeLoadedL: payload.volumeLoadedL,
      beneficiaryStatus: 'pending',
      status: 'scheduled',
      clientInvoiceGreenLight: 'locked',
      subcontractorPayoutStatus: 'pending_proof',
      createdAt: new Date().toISOString(),
    };
    updateActiveTenant((cur) => ({
      ...cur,
      dispatchTrips: [newTrip, ...(cur.dispatchTrips ?? [])],
    }));
    if (INITIAL_STRICT_AUTH && authSession) {
      void persistTenantMutation<{ id?: string; waybill_no?: string }>('/api/dispatch-trips', 'POST', {
        waybill_no: newTrip.waybillNo,
        client_waybill_ref: newTrip.clientWaybillRef,
        sub_job_ref: newTrip.subJobRef,
        source_id: payload.sourceId,
        subcontractor_id: payload.subcontractorId,
        tanker_id: payload.tankerId,
        beneficiary_id: payload.beneficiaryId,
        client_id: payload.clientId,
        contract_id: payload.contractId,
        driver_name: payload.driverName,
      })
        .then((saved) => {
          if (saved?.id) {
            updateActiveTenant((cur) => ({
              ...cur,
              dispatchTrips: (cur.dispatchTrips ?? []).map((t) =>
                t.id === newTrip.id
                  ? { ...t, id: String(saved.id), waybillNo: saved.waybill_no ? String(saved.waybill_no) : t.waybillNo }
                  : t,
              ),
            }));
          }
        })
        .catch(() => { });
    }
    return { ok: true };
  }

  function handleBeneficiaryConfirmReceipt(payload: {
    tripId: string;
    decision: 'confirmed' | 'rejected';
    sealsIntact: boolean;
    deliveryFrcMgL: number;
    deliveryTurbidityNtu: number;
    tasteOk: boolean;
    visualOk: boolean;
    smellOk: boolean;
    volumeReceivedL: number;
    notes: string;
  }): { ok: boolean; error?: string; capaCreated?: number } {
    const trip = (activeTenant!.dispatchTrips ?? []).find((t) => t.id === payload.tripId);
    if (!trip) return { ok: false, error: 'Trip not found.' };
    const evaluation = evaluateBeneficiaryReceipt({
      trip,
      decision: payload.decision,
      sealsIntact: payload.sealsIntact,
      deliveryFrcMgL: payload.deliveryFrcMgL,
      deliveryTurbidityNtu: payload.deliveryTurbidityNtu,
      tasteOk: payload.tasteOk,
      visualOk: payload.visualOk,
      smellOk: payload.smellOk,
      volumeReceivedL: payload.volumeReceivedL,
      notes: payload.notes,
    });
    updateActiveTenant((cur) => ({
      ...cur,
      dispatchTrips: (cur.dispatchTrips ?? []).map((t) =>
        t.id === payload.tripId
          ? {
            ...t,
            sealsIntact: payload.sealsIntact,
            deliveryFrcMgL: payload.deliveryFrcMgL,
            deliveryTurbidityNtu: payload.deliveryTurbidityNtu,
            tasteOk: payload.tasteOk,
            visualOk: payload.visualOk,
            smellOk: payload.smellOk,
            volumeReceivedL: payload.volumeReceivedL,
            beneficiaryNotes: payload.notes,
            beneficiaryStatus: evaluation.accepted ? 'confirmed' : 'rejected',
            beneficiaryConfirmedAt: new Date().toISOString(),
            status: evaluation.accepted ? 'confirmed' : 'rejected',
            clientInvoiceGreenLight: evaluation.accepted ? 'locked' : 'locked',
          }
          : t,
      ),
      waterSources: evaluation.isolateAssets
        ? (cur.waterSources ?? []).map((s) =>
          s.id === trip.sourceId ? { ...s, approvalStatus: 'suspended' } : s,
        )
        : cur.waterSources,
      fleetTankers: evaluation.isolateAssets
        ? (cur.fleetTankers ?? []).map((k) =>
          k.id === trip.tankerId ? { ...k, active: false } : k,
        )
        : cur.fleetTankers,
      capaIncidents: [...evaluation.generatedCapas, ...(cur.capaIncidents ?? [])],
    }));
    if (INITIAL_STRICT_AUTH && authSession) {
      void persistTenantMutation(
        `/api/dispatch-trips/${encodeURIComponent(payload.tripId)}/beneficiary-verify`,
        'POST',
        {
          beneficiary_status: payload.decision,
          seals_intact: payload.sealsIntact,
          delivery_frc_mg_l: payload.deliveryFrcMgL,
          delivery_turbidity_ntu: payload.deliveryTurbidityNtu,
          taste_ok: payload.tasteOk,
          visual_ok: payload.visualOk,
          smell_ok: payload.smellOk,
          volume_received_l: payload.volumeReceivedL,
          beneficiary_notes: payload.notes,
        },
      ).catch(() => { });
    }
    return { ok: true, capaCreated: evaluation.generatedCapas.length };
  }

  function handleToggleGreenLight(tripId: string): { ok: boolean; error?: string } {
    const trip = (activeTenant!.dispatchTrips ?? []).find((t) => t.id === tripId);
    if (!trip || trip.beneficiaryStatus !== 'confirmed') {
      return { ok: false, error: 'Beneficiary receipt confirmation is required before green-light.' };
    }
    updateActiveTenant((cur) => ({
      ...cur,
      dispatchTrips: (cur.dispatchTrips ?? []).map((t) =>
        t.id === tripId ? { ...t, clientInvoiceGreenLight: 'green_lit' } : t,
      ),
    }));
    if (INITIAL_STRICT_AUTH && authSession) {
      void persistTenantMutation(
        `/api/dispatch-trips/${encodeURIComponent(tripId)}/green-light`,
        'POST',
        {},
      ).catch(() => { });
    }
    return { ok: true };
  }

  function handleCloseCapa(capaId: string) {
    updateActiveTenant((cur) => ({
      ...cur,
      capaIncidents: (cur.capaIncidents ?? []).map((c) =>
        c.id === capaId ? { ...c, status: 'closed', closedAt: new Date().toISOString() } : c,
      ),
    }));
    if (INITIAL_STRICT_AUTH && authSession) {
      void persistTenantMutation(
        `/api/capa-incidents/${encodeURIComponent(capaId)}/update`,
        'POST',
        { status: 'closed' },
      ).catch(() => { });
    }
  }

  function handleReactivateSource(sourceId: string) {
    updateActiveTenant((cur) => ({
      ...cur,
      waterSources: (cur.waterSources ?? []).map((s) =>
        s.id === sourceId ? { ...s, approvalStatus: 'pending_test' } : s,
      ),
    }));
    if (INITIAL_STRICT_AUTH && authSession) {
      void persistTenantMutation(
        `/api/water-sources/${encodeURIComponent(sourceId)}`,
        'PATCH',
        { approval_status: 'pending_test' },
      ).catch(() => { });
    }
  }

  async function handleCreateClient(payload: ClientCrudPayload): Promise<{ ok: boolean; error?: string }> {
    if (INITIAL_STRICT_AUTH && authSession) {
      try {
        const saved = await persistTenantMutation<Record<string, unknown>>('/api/clients', 'POST', {
          client_code: payload.clientCode,
          client_name: payload.clientName,
          currency: payload.currency,
          default_frc_min_ppm: payload.defaultFrcMinPpm,
          default_frc_max_ppm: payload.defaultFrcMaxPpm,
          status: payload.status ?? 'active',
        });
        if (saved) {
          const nextClient = {
            clientId: String(saved.client_id ?? saved.id ?? `cl-${Date.now()}`),
            tenantId: String(saved.tenant_id ?? activeTenant!.info.tenantId ?? 'tenant'),
            clientCode: String(saved.client_code ?? payload.clientCode),
            clientName: String(saved.client_name ?? payload.clientName),
            currency: String(saved.currency ?? payload.currency),
            defaultFrcMinPpm: Number(saved.default_frc_min_ppm ?? payload.defaultFrcMinPpm),
            defaultFrcMaxPpm: Number(saved.default_frc_max_ppm ?? payload.defaultFrcMaxPpm),
            status: (String(saved.status ?? 'active') as 'active' | 'inactive' | 'archived'),
          };
          updateActiveTenant((cur) => ({ ...cur, clients: [...cur.clients, nextClient] }));
          return { ok: true };
        }
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : localizeAuthError(500, undefined, locale) };
      }
    }
    const newId = `cl-${Date.now()}`;
    updateActiveTenant((cur) => ({
      ...cur,
      clients: [
        ...cur.clients,
        {
          clientId: newId,
          tenantId: cur.info.tenantId ?? cur.info.slug ?? 'tenant',
          clientCode: payload.clientCode,
          clientName: payload.clientName,
          currency: payload.currency,
          defaultFrcMinPpm: payload.defaultFrcMinPpm,
          defaultFrcMaxPpm: payload.defaultFrcMaxPpm,
          status: 'active',
        },
      ],
    }));
    return { ok: true };
  }

  async function handleUpdateClient(
    clientId: string,
    payload: Partial<ClientCrudPayload>,
  ): Promise<{ ok: boolean; error?: string }> {
    if (INITIAL_STRICT_AUTH && authSession) {
      try {
        await persistTenantMutation(`/api/clients/${encodeURIComponent(clientId)}`, 'PATCH', {
          client_code: payload.clientCode,
          client_name: payload.clientName,
          currency: payload.currency,
          default_frc_min_ppm: payload.defaultFrcMinPpm,
          default_frc_max_ppm: payload.defaultFrcMaxPpm,
          status: payload.status,
        });
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : localizeAuthError(500, undefined, locale) };
      }
    }
    updateActiveTenant((cur) => ({
      ...cur,
      clients: cur.clients.map((c) =>
        c.clientId === clientId
          ? {
            ...c,
            clientCode: payload.clientCode ?? c.clientCode,
            clientName: payload.clientName ?? c.clientName,
            currency: payload.currency ?? c.currency,
            defaultFrcMinPpm: payload.defaultFrcMinPpm ?? c.defaultFrcMinPpm,
            defaultFrcMaxPpm: payload.defaultFrcMaxPpm ?? c.defaultFrcMaxPpm,
            status: payload.status ?? c.status,
          }
          : c,
      ),
    }));
    return { ok: true };
  }

  async function handleDeactivateClient(clientId: string): Promise<{ ok: boolean; error?: string }> {
    if (INITIAL_STRICT_AUTH && authSession) {
      try {
        await persistTenantMutation(`/api/clients/${encodeURIComponent(clientId)}`, 'DELETE', {});
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : localizeAuthError(409, undefined, locale) };
      }
    }
    updateActiveTenant((cur) => ({
      ...cur,
      clients: cur.clients.map((c) => (c.clientId === clientId ? { ...c, status: 'inactive' } : c)),
    }));
    return { ok: true };
  }

  async function handleCreateSubcontractor(
    payload: SubcontractorCrudPayload,
  ): Promise<{ ok: boolean; error?: string }> {
    if (INITIAL_STRICT_AUTH && authSession) {
      try {
        const saved = await persistTenantMutation<Record<string, unknown>>('/api/subcontractors', 'POST', {
          vendor_code: payload.vendorCode,
          vendor_name: payload.vendorName,
          contact_person: payload.contactPerson,
          phone: payload.phone,
          tax_id: payload.taxId,
          status: payload.status ?? 'active',
        });
        if (saved) {
          const nextSub = {
            subcontractorId: String(saved.subcontractor_id ?? saved.id ?? `sub-${Date.now()}`),
            tenantId: String(saved.tenant_id ?? activeTenant!.info.tenantId ?? 'tenant'),
            vendorCode: String(saved.vendor_code ?? payload.vendorCode),
            vendorName: String(saved.vendor_name ?? payload.vendorName),
            contactPerson: String(saved.contact_person ?? payload.contactPerson),
            phone: String(saved.phone ?? payload.phone),
            taxId: String(saved.tax_id ?? payload.taxId ?? ''),
            bankDetails: {
              bankName: '',
              accountName: payload.vendorName,
              accountNumber: '',
              ibanOrSwift: '',
              currency: 'USD',
            },
            status: (String(saved.status ?? 'active') as 'active' | 'inactive' | 'suspended'),
          };
          updateActiveTenant((cur) => ({ ...cur, subcontractors: [...cur.subcontractors, nextSub] }));
          return { ok: true };
        }
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : localizeAuthError(500, undefined, locale) };
      }
    }
    updateActiveTenant((cur) => ({
      ...cur,
      subcontractors: [
        ...cur.subcontractors,
        {
          subcontractorId: `sub-${Date.now()}`,
          tenantId: cur.info.tenantId ?? cur.info.slug ?? 'tenant',
          vendorCode: payload.vendorCode,
          vendorName: payload.vendorName,
          contactPerson: payload.contactPerson,
          phone: payload.phone,
          taxId: payload.taxId ?? '',
          bankDetails: { bankName: '', accountName: payload.vendorName, accountNumber: '', ibanOrSwift: '', currency: 'USD' },
          status: 'active',
        },
      ],
    }));
    return { ok: true };
  }

  async function handleUpdateSubcontractor(
    subcontractorId: string,
    payload: Partial<SubcontractorCrudPayload>,
  ): Promise<{ ok: boolean; error?: string }> {
    if (INITIAL_STRICT_AUTH && authSession) {
      try {
        await persistTenantMutation(`/api/subcontractors/${encodeURIComponent(subcontractorId)}`, 'PATCH', {
          vendor_code: payload.vendorCode,
          vendor_name: payload.vendorName,
          contact_person: payload.contactPerson,
          phone: payload.phone,
          tax_id: payload.taxId,
          status: payload.status,
        });
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : localizeAuthError(500, undefined, locale) };
      }
    }
    updateActiveTenant((cur) => ({
      ...cur,
      subcontractors: cur.subcontractors.map((s) =>
        s.subcontractorId === subcontractorId
          ? {
            ...s,
            vendorCode: payload.vendorCode ?? s.vendorCode,
            vendorName: payload.vendorName ?? s.vendorName,
            contactPerson: payload.contactPerson ?? s.contactPerson,
            phone: payload.phone ?? s.phone,
            taxId: payload.taxId ?? s.taxId,
            status: payload.status ?? s.status,
          }
          : s,
      ),
    }));
    return { ok: true };
  }

  async function handleDeactivateSubcontractor(subcontractorId: string): Promise<{ ok: boolean; error?: string }> {
    if (INITIAL_STRICT_AUTH && authSession) {
      try {
        await persistTenantMutation(`/api/subcontractors/${encodeURIComponent(subcontractorId)}`, 'DELETE', {});
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : localizeAuthError(409, undefined, locale) };
      }
    }
    updateActiveTenant((cur) => ({
      ...cur,
      subcontractors: cur.subcontractors.map((s) =>
        s.subcontractorId === subcontractorId ? { ...s, status: 'inactive' } : s,
      ),
    }));
    return { ok: true };
  }

  async function handleCreateBeneficiaryHf(
    payload: BeneficiaryHfCrudPayload,
  ): Promise<{ ok: boolean; error?: string }> {
    const parts = (payload.hubDestination || 'Aden FO | Aden').split('|');
    const hubFo = (parts[0] || 'Aden FO').trim();
    const destination = (parts[1] || payload.governorate || 'Aden').trim();
    if (INITIAL_STRICT_AUTH && authSession) {
      try {
        const saved = await persistTenantMutation<Record<string, unknown>>('/api/beneficiaries', 'POST', {
          client_id: payload.clientId || undefined,
          hf_code: payload.hfCode,
          hf_name: payload.hfName,
          governorate: payload.governorate,
          district: payload.district,
          hub_destination: payload.hubDestination,
          focal_point_name: payload.focalPointName,
          focal_point_phone: payload.focalPointPhone,
          focal_point_email: payload.focalPointEmail,
          target_monthly_liters: payload.targetMonthlyLiters,
          duration_months: payload.durationMonths,
          storage_tank_capacity_l: payload.storageTankCapacityL ?? 20000,
        });
        if (saved) {
          const newFid = Number(saved.facility_id ?? Date.now());
          const matchedLta = LTA_RATES_28.find(
            (r) => `${r.hubFo} | ${r.destination}`.toLowerCase() === `${hubFo} | ${destination}`.toLowerCase(),
          );
          updateActiveTenant((cur) => ({
            ...cur,
            facilities: [
              ...cur.facilities,
              {
                id: newFid,
                clientId: String(saved.client_id ?? payload.clientId ?? ''),
                facilityCode: String(saved.hf_code ?? payload.hfCode),
                name: String(saved.hf_name ?? payload.hfName),
                hubFo,
                governorate: String(saved.governorate ?? payload.governorate),
                district: String(saved.district ?? payload.district ?? ''),
                destination,
                ltaRateId: matchedLta?.id ?? LTA_RATES_28[0]?.id ?? 1,
                monthlyLiters: Number(saved.target_monthly_liters ?? payload.targetMonthlyLiters),
                durationMonths: Number(saved.duration_months ?? payload.durationMonths),
                kmAsphalt: 0,
                kmNonAsphalt: 0,
                kmPumpy: 0,
                isActive: true,
              },
            ],
          }));
          return { ok: true };
        }
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : localizeAuthError(500, undefined, locale) };
      }
    }
    const nextId = Math.max(0, ...activeTenant!.facilities.map((f) => f.id)) + 1;
    const matchedLta = LTA_RATES_28.find(
      (r) => `${r.hubFo} | ${r.destination}`.toLowerCase() === `${hubFo} | ${destination}`.toLowerCase(),
    );
    updateActiveTenant((cur) => ({
      ...cur,
      facilities: [
        ...cur.facilities,
        {
          id: nextId,
          clientId: payload.clientId,
          facilityCode: payload.hfCode,
          name: payload.hfName,
          hubFo,
          governorate: payload.governorate,
          district: payload.district,
          destination,
          ltaRateId: matchedLta?.id ?? LTA_RATES_28[0]?.id ?? 1,
          monthlyLiters: payload.targetMonthlyLiters,
          durationMonths: payload.durationMonths,
          kmAsphalt: 0,
          kmNonAsphalt: 0,
          kmPumpy: 0,
          isActive: true,
        },
      ],
    }));
    return { ok: true };
  }

  async function handleUpdateBeneficiaryHf(
    facilityId: number,
    payload: Partial<BeneficiaryHfCrudPayload>,
  ): Promise<{ ok: boolean; error?: string }> {
    if (INITIAL_STRICT_AUTH && authSession) {
      try {
        await persistTenantMutation(`/api/beneficiaries/${encodeURIComponent(String(facilityId))}`, 'PATCH', {
          client_id: payload.clientId,
          hf_code: payload.hfCode,
          hf_name: payload.hfName,
          governorate: payload.governorate,
          district: payload.district,
          hub_destination: payload.hubDestination,
          focal_point_name: payload.focalPointName,
          focal_point_phone: payload.focalPointPhone,
          focal_point_email: payload.focalPointEmail,
          target_monthly_liters: payload.targetMonthlyLiters,
          duration_months: payload.durationMonths,
          storage_tank_capacity_l: payload.storageTankCapacityL,
          status: payload.status,
        });
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : localizeAuthError(500, undefined, locale) };
      }
    }
    const parts = payload.hubDestination ? payload.hubDestination.split('|') : null;
    updateActiveTenant((cur) => ({
      ...cur,
      facilities: cur.facilities.map((f) =>
        f.id === facilityId
          ? {
            ...f,
            clientId: payload.clientId ?? f.clientId,
            facilityCode: payload.hfCode ?? f.facilityCode,
            name: payload.hfName ?? f.name,
            governorate: payload.governorate ?? f.governorate,
            district: payload.district ?? f.district,
            hubFo: parts ? parts[0].trim() : f.hubFo,
            destination: parts && parts[1] ? parts[1].trim() : f.destination,
            monthlyLiters: payload.targetMonthlyLiters ?? f.monthlyLiters,
            durationMonths: payload.durationMonths ?? f.durationMonths,
            isActive: payload.status ? payload.status === 'active' : f.isActive,
          }
          : f,
      ),
    }));
    return { ok: true };
  }

  async function handleDeactivateBeneficiaryHf(facilityId: number): Promise<{ ok: boolean; error?: string }> {
    if (INITIAL_STRICT_AUTH && authSession) {
      try {
        await persistTenantMutation(`/api/beneficiaries/${encodeURIComponent(String(facilityId))}`, 'DELETE', {});
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : localizeAuthError(409, undefined, locale) };
      }
    }
    updateActiveTenant((cur) => ({
      ...cur,
      facilities: cur.facilities.map((f) => (f.id === facilityId ? { ...f, isActive: false } : f)),
    }));
    return { ok: true };
  }

  async function handleCreateWaterSource(
    payload: WaterSourceCrudPayload,
  ): Promise<{ ok: boolean; error?: string }> {
    if (INITIAL_STRICT_AUTH && authSession) {
      try {
        const saved = await persistTenantMutation<Record<string, unknown>>('/api/water-sources', 'POST', {
          code: payload.code,
          name: payload.name,
          governorate: payload.governorate,
          district: payload.district,
          authority_approval_no: payload.authorityApprovalNo,
          daily_capacity_m3: payload.dailyCapacityM3,
          cost_per_m3_usd: payload.costPerM3Usd,
          owner_name: payload.ownerName,
          owner_phone: payload.ownerPhone,
          is_backup: payload.isBackup,
        });
        if (saved) {
          const nextSrc = {
            id: String(saved.id ?? `ws-${Date.now()}`),
            tenantId: String(saved.tenant_id ?? activeTenant!.info.tenantId ?? 'tenant'),
            vendorId: String(saved.vendor_id ?? 'vendor'),
            code: String(saved.code ?? payload.code),
            name: String(saved.name ?? payload.name),
            governorate: String(saved.governorate ?? payload.governorate),
            district: String(saved.district ?? payload.district ?? ''),
            authorityApprovalNo: String(saved.authority_approval_no ?? payload.authorityApprovalNo ?? ''),
            dailyCapacityM3: Number(saved.daily_capacity_m3 ?? payload.dailyCapacityM3),
            costPerM3Usd: Number(saved.cost_per_m3_usd ?? payload.costPerM3Usd),
            ownerName: String(saved.owner_name ?? payload.ownerName ?? ''),
            ownerPhone: String(saved.owner_phone ?? payload.ownerPhone ?? ''),
            approvalStatus: 'pending_test' as const,
            isBackup: Boolean(saved.is_backup ?? payload.isBackup),
            createdAt: String(saved.created_at ?? new Date().toISOString()),
          };
          updateActiveTenant((cur) => ({
            ...cur,
            waterSources: [...(cur.waterSources ?? []), nextSrc],
          }));
          return { ok: true };
        }
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : localizeAuthError(500, undefined, locale) };
      }
    }
    updateActiveTenant((cur) => ({
      ...cur,
      waterSources: [
        ...(cur.waterSources ?? []),
        {
          id: `ws-${Date.now()}`,
          tenantId: cur.info.tenantId ?? cur.info.slug ?? 'tenant',
          vendorId: 'vendor',
          code: payload.code,
          name: payload.name,
          governorate: payload.governorate,
          district: payload.district,
          authorityApprovalNo: payload.authorityApprovalNo,
          dailyCapacityM3: payload.dailyCapacityM3,
          costPerM3Usd: payload.costPerM3Usd,
          ownerName: payload.ownerName,
          ownerPhone: payload.ownerPhone,
          approvalStatus: 'pending_test',
          isBackup: payload.isBackup,
          createdAt: new Date().toISOString(),
        },
      ],
    }));
    return { ok: true };
  }

  async function handleUpdateWaterSource(
    sourceId: string,
    payload: Partial<WaterSourceCrudPayload>,
  ): Promise<{ ok: boolean; error?: string }> {
    if (INITIAL_STRICT_AUTH && authSession) {
      try {
        await persistTenantMutation(`/api/water-sources/${encodeURIComponent(sourceId)}`, 'PATCH', {
          code: payload.code,
          name: payload.name,
          governorate: payload.governorate,
          district: payload.district,
          authority_approval_no: payload.authorityApprovalNo,
          daily_capacity_m3: payload.dailyCapacityM3,
          cost_per_m3_usd: payload.costPerM3Usd,
          owner_name: payload.ownerName,
          owner_phone: payload.ownerPhone,
          is_backup: payload.isBackup,
        });
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : localizeAuthError(500, undefined, locale) };
      }
    }
    updateActiveTenant((cur) => ({
      ...cur,
      waterSources: (cur.waterSources ?? []).map((s) =>
        s.id === sourceId
          ? {
            ...s,
            code: payload.code ?? s.code,
            name: payload.name ?? s.name,
            governorate: payload.governorate ?? s.governorate,
            district: payload.district ?? s.district,
            authorityApprovalNo: payload.authorityApprovalNo ?? s.authorityApprovalNo,
            dailyCapacityM3: payload.dailyCapacityM3 ?? s.dailyCapacityM3,
            costPerM3Usd: payload.costPerM3Usd ?? s.costPerM3Usd,
            ownerName: payload.ownerName ?? s.ownerName,
            ownerPhone: payload.ownerPhone ?? s.ownerPhone,
            isBackup: payload.isBackup ?? s.isBackup,
          }
          : s,
      ),
    }));
    return { ok: true };
  }

  async function handleDeactivateWaterSource(sourceId: string): Promise<{ ok: boolean; error?: string }> {
    if (INITIAL_STRICT_AUTH && authSession) {
      try {
        await persistTenantMutation(`/api/water-sources/${encodeURIComponent(sourceId)}`, 'DELETE', {});
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : localizeAuthError(409, undefined, locale) };
      }
    }
    updateActiveTenant((cur) => ({
      ...cur,
      waterSources: (cur.waterSources ?? []).map((s) =>
        s.id === sourceId ? { ...s, approvalStatus: 'suspended' } : s,
      ),
    }));
    return { ok: true };
  }

  function handleSettleEntry(entryId: string, action: 'mark_client_paid' | 'mark_sub_paid') {
    const entry = (activeTenant!.settlementLedger ?? []).find((s) => s.id === entryId);
    updateActiveTenant((cur) => ({
      ...cur,
      settlementLedger: (cur.settlementLedger ?? []).map((s) =>
        s.id === entryId
          ? {
            ...s,
            clientInvoiceGreenLight:
              action === 'mark_client_paid' ? 'paid' : s.clientInvoiceGreenLight,
            subcontractorPayoutStatus:
              action === 'mark_sub_paid' ? 'paid' : s.subcontractorPayoutStatus,
            updatedAt: new Date().toISOString(),
          }
          : s,
      ),
    }));
    if (INITIAL_STRICT_AUTH && authSession && entry?.tripId) {
      void persistTenantMutation(
        `/api/dispatch-trips/${encodeURIComponent(entry.tripId)}/settle`,
        'POST',
        { action },
      ).catch(() => { });
    }
  }

  async function handleCreateInvite(payload: CreateInviteFormPayload): Promise<{
    ok: boolean;
    invite?: PortalInviteLink;
    error?: string;
  }> {
    try {
      setGateAlert(null);
      enforceBillingGate();
    } catch (err) {
      const msg = err instanceof Error ? err.message : t('users.feedback.writeBlocked');
      setGateAlert(msg);
      return { ok: false, error: msg };
    }

    if (INITIAL_STRICT_AUTH && authSession) {
      try {
        const saved = await persistTenantMutation<Record<string, unknown>>('/api/invites', 'POST', {
          portal_role: payload.portalRole,
          label: payload.label,
          invite_email: payload.inviteEmail,
          email_domain: payload.emailDomain,
          require_mfa: Boolean(payload.requireMfa),
          client_id: payload.clientId,
          subcontractor_id: payload.subcontractorId,
          source_id: payload.sourceId,
          beneficiary_id: payload.beneficiaryId,
          ttl_hours: payload.ttlHours,
          single_use: payload.singleUse,
          max_uses: payload.maxUses,
        });
        if (saved) {
          const mapped = mapBackendInvite(saved);
          updateActiveTenant((cur) => ({
            ...cur,
            portalInvites: [mapped, ...(cur.portalInvites ?? [])],
          }));
          notifyWorkspaceMutated(['users'], 'App.handleCreateInvite');
          return { ok: true, invite: mapped };
        }
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : t('feedback.error') };
      }
    }

    const actorClientId = activeRole === 'client_portal' ? boundClientId : undefined;
    const res = createPortalInvite({
      tenantId: activeTenant!.info.tenantId ?? activeTenant!.info.slug ?? hostKey,
      tenantSlug: activeTenant!.info.slug ?? hostKey,
      actorRole: activeRole!,
      actorClientId,
      portalRole: payload.portalRole,
      label: payload.label,
      inviteEmail: payload.inviteEmail,
      emailDomain: payload.emailDomain,
      requireMfa: payload.requireMfa,
      clientId: payload.clientId,
      subcontractorId: payload.subcontractorId,
      sourceId: payload.sourceId,
      beneficiaryId: payload.beneficiaryId,
      ttlHours: payload.ttlHours,
      singleUse: payload.singleUse,
      maxUses: payload.maxUses,
      rootDomain: CONFIGURED_ROOT_DOMAIN,
    });
    if (!res.ok || !('invite' in res)) {
      updateActiveTenant((cur) => ({
        ...cur,
        accessAuditLogs: [res.audit, ...(cur.accessAuditLogs ?? [])],
      }));
      return { ok: false, error: 'error' in res ? res.error : 'Failed to create portal invite.' };
    }
    updateActiveTenant((cur) => ({
      ...cur,
      portalInvites: [res.invite, ...(cur.portalInvites ?? [])],
      accessAuditLogs: [res.audit, ...(cur.accessAuditLogs ?? [])],
    }));
    return { ok: true, invite: res.invite };
  }

  async function handleResendInvite(
    inviteId: string,
    ttlHours?: number,
  ): Promise<{ ok: boolean; invite?: PortalInviteLink; error?: string }> {
    try {
      setGateAlert(null);
      enforceBillingGate();
    } catch (err) {
      const msg = err instanceof Error ? err.message : t('users.feedback.writeBlocked');
      setGateAlert(msg);
      return { ok: false, error: msg };
    }
    if (INITIAL_STRICT_AUTH && authSession) {
      try {
        const saved = await persistTenantMutation<Record<string, unknown>>(
          `/api/invites/${encodeURIComponent(inviteId)}/resend`,
          'POST',
          { ttl_hours: ttlHours ?? 72 },
        );
        if (saved) {
          const mapped = mapBackendInvite(saved);
          updateActiveTenant((cur) => ({
            ...cur,
            portalInvites: (cur.portalInvites ?? []).map((inv) =>
              inv.id === inviteId ? mapped : inv,
            ),
          }));
          return { ok: true, invite: mapped };
        }
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : t('feedback.error') };
      }
    }
    const actorClientId = activeRole === 'client_portal' ? boundClientId : undefined;
    const res = resendPortalInvite({
      invites: activeTenant!.portalInvites ?? [],
      inviteId,
      tenantId: activeTenant!.info.tenantId ?? activeTenant!.info.slug ?? hostKey,
      actorRole: activeRole!,
      actorClientId,
      ttlHours,
    });
    if (!res.ok || !('invite' in res)) {
      updateActiveTenant((cur) => ({
        ...cur,
        accessAuditLogs: [res.audit, ...(cur.accessAuditLogs ?? [])],
      }));
      return { ok: false, error: 'error' in res ? res.error : 'Failed to resend portal invite.' };
    }
    updateActiveTenant((cur) => ({
      ...cur,
      portalInvites: res.invites,
      accessAuditLogs: [res.audit, ...(cur.accessAuditLogs ?? [])],
    }));
    return { ok: true, invite: res.invite };
  }

  async function handleRevokeInvite(inviteId: string): Promise<{ ok: boolean; error?: string }> {
    try {
      setGateAlert(null);
      enforceBillingGate();
    } catch (err) {
      const msg = err instanceof Error ? err.message : t('users.feedback.writeBlocked');
      setGateAlert(msg);
      return { ok: false, error: msg };
    }
    if (INITIAL_STRICT_AUTH && authSession) {
      try {
        const saved = await persistTenantMutation<Record<string, unknown>>(
          `/api/invites/${encodeURIComponent(inviteId)}/revoke`,
          'POST',
          {},
        );
        updateActiveTenant((cur) => ({
          ...cur,
          portalInvites: (cur.portalInvites ?? []).map((inv) =>
            inv.id === inviteId
              ? saved
                ? mapBackendInvite(saved)
                : { ...inv, status: 'revoked' as const }
              : inv,
          ),
        }));
        return { ok: true };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : t('feedback.error') };
      }
    }
    const actorClientId = activeRole === 'client_portal' ? boundClientId : undefined;
    const res = revokePortalInvite({
      invites: activeTenant!.portalInvites ?? [],
      inviteId,
      tenantId: activeTenant!.info.tenantId ?? activeTenant!.info.slug ?? hostKey,
      actorRole: activeRole!,
      actorClientId,
    });
    if (!res.ok || !('invites' in res)) {
      updateActiveTenant((cur) => ({
        ...cur,
        accessAuditLogs: [res.audit, ...(cur.accessAuditLogs ?? [])],
      }));
      return { ok: false, error: 'error' in res ? res.error : 'Failed to revoke portal invite.' };
    }
    updateActiveTenant((cur) => ({
      ...cur,
      portalInvites: res.invites,
      accessAuditLogs: [res.audit, ...(cur.accessAuditLogs ?? [])],
    }));
    return { ok: true };
  }

  function handleOpenPreviewInvite(invite: PortalInviteLink) {
    if (!invite.rawToken) {
      setGateAlert('Raw invite token is only available immediately after creation.');
      return;
    }
    const res = redeemPortalInvite({
      invites: activeTenant!.portalInvites ?? [],
      tenantId: activeTenant!.info.tenantId ?? activeTenant!.info.slug ?? hostKey,
      incomingHost: typeof window === 'undefined' ? 'localhost' : window.location.hostname,
      portalRole: invite.portalRole,
      rawToken: invite.rawToken,
      rootDomain: CONFIGURED_ROOT_DOMAIN,
      hostOptions:
        typeof window === 'undefined'
          ? { allowPreviewHosts: true }
          : getHostParseOptions(window.location.hostname),
    });
    updateActiveTenant((cur) => ({
      ...cur,
      portalInvites: res.invites,
      accessAuditLogs: [res.audit, ...(cur.accessAuditLogs ?? [])],
    }));
    if (res.ok && 'matched' in res) {
      applyRedeemedInviteInMemory(res.matched);
    } else {
      setGateAlert('error' in res ? res.error : 'Invite preview failed.');
    }
  }

  function handleImportMonthlyPlans(plans: MonthlyPlan[]) {
    setGateAlert(null);
    enforceBillingGate();
    updateActiveTenant((cur) => {
      const next = [...(cur.monthlyPlans ?? [])];
      for (const plan of plans) {
        const idx = next.findIndex(
          (p) => p.beneficiaryId === plan.beneficiaryId && p.monthYyyyMm === plan.monthYyyyMm,
        );
        if (idx >= 0) {
          next[idx] = { ...next[idx], ...plan };
        } else {
          next.unshift(plan);
        }
      }
      return { ...cur, monthlyPlans: next };
    });
  }

  function handleImportWaterQualityTests(tests: WaterQualityTest[]) {
    setGateAlert(null);
    enforceBillingGate();
    updateActiveTenant((cur) => ({
      ...cur,
      waterQualityTests: [...tests, ...(cur.waterQualityTests ?? [])],
    }));
  }

  function handleImportBeneficiaryReceipts(receipts: ParsedBeneficiaryReceipt[]) {
    setGateAlert(null);
    enforceBillingGate();
    updateActiveTenant((cur) => ({
      ...cur,
      dispatchTrips: (cur.dispatchTrips ?? []).map((t) => {
        const match = receipts.find(
          (rc) =>
            (t.clientWaybillRef ?? '').toLowerCase() === rc.clientWaybillRef.toLowerCase() ||
            t.waybillNo.toLowerCase() === rc.clientWaybillRef.toLowerCase(),
        );
        if (!match) return t;
        return {
          ...t,
          volumeReceivedL: match.receivedLiters,
          sealsIntact: match.sealsIntact,
          deliveryFrcMgL: match.deliveryFrcMgL,
          deliveryTurbidityNtu: match.deliveryTurbidityNtu,
          tasteOk: match.tasteOk,
          visualOk: match.visualOk,
          smellOk: match.smellOk,
          beneficiaryStatus: match.beneficiaryStatus,
          beneficiaryNotes: match.notes || t.beneficiaryNotes,
          beneficiaryConfirmedAt: new Date().toISOString(),
          status: match.beneficiaryStatus === 'confirmed' ? 'confirmed' : 'rejected',
        };
      }),
    }));
  }

  function handlePortalAuditEvent(event: {
    action: string;
    resourceType: string;
    resourceId?: string;
    outcome: 'allowed' | 'denied';
    reason?: string;
  }) {
    if (!activeRole) return;
    updateActiveTenant((cur) => ({
      ...cur,
      accessAuditLogs: [
        createAuditEntry({
          tenantId: cur.info.tenantId ?? cur.info.slug ?? 'tenant',
          actorRole: activeRole,
          action: event.action,
          resourceType: event.resourceType,
          resourceId: event.resourceId,
          outcome: event.outcome,
          reason: event.reason,
        }),
        ...(cur.accessAuditLogs ?? []),
      ],
    }));
  }

  const activeNavMeta = visibleNavItems.find((n) => n.id === activeTab) ?? visibleNavItems[0];
  const activeClientObj = activeTenant.clients.find((c) => c.clientId === boundClientId);
  const activeSubObj = activeTenant.subcontractors.find(
    (s) => s.subcontractorId === boundSubcontractorId,
  );
  const legacyRole = toLegacyRole(activeRole);
  const roleLabel =
    activeRole === 'client_portal' && activeClientObj
      ? `${t('role.client_portal')} (${activeClientObj.clientCode})`
      : activeRole === 'subcontractor_portal' && activeSubObj
        ? `${t('role.subcontractor_portal')} (${activeSubObj.vendorCode})`
        : t(`role.${activeRole}`);

  const roleInfo = {
    ...ROLE_META[activeRole],
    label: roleLabel,
  };

  const sidebarContent = (
    <div className="flex flex-col h-full">
      {/* Tenant White-Label Identity */}
      <div className="px-5 py-5 border-b border-slate-800 space-y-2">
        <div className="flex items-center gap-3 min-w-0">
          {!logoError && activeTenant.branding.logoUrl ? (
            <img
              src={activeTenant.branding.logoUrl}
              alt={activeTenant.branding.displayName}
              referrerPolicy="no-referrer"
              onError={() => setLogoError(true)}
              className="h-8 w-auto object-contain shrink-0"
            />
          ) : (
            <div
              className="h-8 w-8 rounded flex items-center justify-center text-xs font-bold text-white shrink-0"
              style={{ backgroundColor: 'var(--brand-primary)' }}
            >
              {activeTenant.info.slug?.slice(0, 3).toUpperCase()}
            </div>
          )}
          <div className="min-w-0">
            <div className="text-sm font-semibold text-slate-50 truncate">
              {activeTenant.branding.displayName}
            </div>
            <div className="text-[11px] font-mono text-slate-400 truncate dir-ltr text-start">
              {activeTenant.info.subdomain}
            </div>
          </div>
        </div>
      </div>

      {/* Role-Filtered Grouped Navigation */}
      <nav aria-label="Portal modules" className="flex-1 px-3 py-4 space-y-4 overflow-y-auto">
        {(
          [
            { key: 'portal', title: t('nav.group.portal') },
            { key: 'tools', title: t('nav.group.tools') },
            { key: 'governance', title: t('nav.group.governance') },
          ] as const
        ).map((section) => {
          const items = visibleNavItems.filter((item) => item.group === section.key);
          if (items.length === 0) return null;
          return (
            <div key={section.key} className="space-y-1">
              <div className="px-3 text-[10px] font-semibold uppercase tracking-wider text-slate-500 text-start">
                {section.title}
              </div>
              {items.map((item) => {
                const Icon = item.icon;
                const isActive = activeTab === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    aria-current={isActive ? 'page' : undefined}
                    onClick={() => {
                      startTransition(() => {
                        setActiveTab(item.id);
                      });
                      setGateAlert(null);
                      setMobileMenuOpen(false);
                    }}
                    className={`w-full flex items-center gap-3 px-3 py-2 text-sm rounded-md text-start whitespace-nowrap ${isActive
                        ? 'text-white font-medium'
                        : 'text-slate-300 hover:text-white hover:bg-slate-800/70'
                      }`}
                    style={isActive ? { backgroundColor: 'var(--brand-primary)' } : undefined}
                  >
                    <Icon className="w-4 h-4 shrink-0" aria-hidden="true" />
                    <span className="truncate">{t(`nav.${item.id}`)}</span>
                  </button>
                );
              })}
            </div>
          );
        })}
      </nav>

      {/* Active Role & Isolation Footer */}
      <div className="p-4 border-t border-slate-800 space-y-3">
        {SHOW_WALKTHROUGH ? (
          <div className="space-y-1.5">
            <div className="text-[11px] text-slate-400">Switch Isolated Portal (Dev)</div>
            <div className="flex flex-wrap gap-1" role="group" aria-label="Switch portal role">
              {WTS_PORTAL_ROLES.map((r) => (
                <button
                  key={r}
                  type="button"
                  aria-pressed={activeRole === r}
                  onClick={() => resetPortalState(r)}
                  className={`flex-1 min-w-[30%] px-1.5 py-1.5 text-[11px] font-medium rounded text-center truncate ${activeRole === r
                      ? 'bg-slate-700 text-white'
                      : 'bg-slate-900 text-slate-400 hover:text-slate-200'
                    }`}
                >
                  {t(`role.${r}.short`)}
                </button>
              ))}
            </div>
          </div>
        ) : (
          <div className="space-y-1 text-[11px] text-start">
            <div className="text-slate-500">{t('common.lockedSession')}</div>
            <div className="font-medium text-slate-200 truncate">{t(`role.${activeRole}`)}</div>
            {activeInviteLabel && (
              <div className="text-[10px] text-sky-400 truncate">
                {t('common.invitePrefix')}: {activeInviteLabel}
              </div>
            )}
          </div>
        )}

        <div className="flex items-center justify-between gap-2 pt-2 border-t border-slate-800/80 text-xs">
          <span dir="ltr" className="font-mono text-[11px] text-slate-400 truncate">
            {activeTenant.info.subdomain ?? `${activeTenant.info.slug}.${CONFIGURED_ROOT_DOMAIN}`}
          </span>
          <button
            type="button"
            onClick={() => {
              void handleLogout();
            }}
            className="inline-flex items-center gap-1 text-slate-400 hover:text-white whitespace-nowrap shrink-0"
          >
            <LogOut className="w-3.5 h-3.5 rtl:rotate-180" aria-hidden="true" />
            {INITIAL_STRICT_AUTH ? t('vendorLogin.signOut') : t('common.backHome')}
          </button>
        </div>
      </div>
    </div>
  );

  return (
    <div dir={dir} className="min-h-screen bg-[#0B1120] text-slate-100 flex flex-col">
      {previewHostBar}
      <div className="flex-1 flex min-h-0">
        {/* Desktop Fixed Sidebar */}
        <aside className="hidden lg:flex lg:flex-col lg:w-72 lg:shrink-0 border-e border-slate-800 bg-[#0F172A] print:hidden">
          {sidebarContent}
        </aside>

        {/* Mobile Navigation Drawer */}
        {mobileMenuOpen && (
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Portal navigation menu"
            className="fixed inset-0 z-50 lg:hidden flex"
          >
            <div
              className="fixed inset-0 bg-black/70"
              onClick={() => setMobileMenuOpen(false)}
            />
            <div className="relative w-72 max-w-[85vw] bg-[#0F172A] border-e border-slate-800 h-full z-10 flex flex-col">
              <div className="flex justify-end px-4 pt-3">
                <button
                  type="button"
                  aria-label={t('common.closeMenu')}
                  onClick={() => setMobileMenuOpen(false)}
                  className="p-1.5 text-slate-400 hover:text-white"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>
              <div className="flex-1 overflow-y-auto">{sidebarContent}</div>
            </div>
          </div>
        )}

        {/* Main Content Area */}
        <div className="flex-1 min-w-0 flex flex-col">
          {/* Top Bar */}
          <header className="border-b border-slate-800 bg-[#0B1120]/95 sticky top-0 z-20 px-4 sm:px-6 py-3 flex flex-wrap items-center justify-between gap-3 print:hidden">
            <div className="flex items-center gap-3 min-w-[160px] max-w-xs flex-1">
              <button
                type="button"
                aria-label={t('common.openMenu')}
                onClick={() => setMobileMenuOpen(true)}
                className="lg:hidden p-1.5 text-slate-300 hover:text-white border border-slate-800 rounded-md shrink-0"
              >
                <Menu className="w-5 h-5" />
              </button>
              <div className="min-w-0 text-start">
                <div className="text-[11px] text-slate-400 truncate">
                  {roleInfo.label} · <span className="dir-ltr">{activeTenant.info.subdomain}</span>
                </div>
                <h1 className="text-sm font-semibold text-slate-100 truncate">
                  {activeNavMeta ? t(`nav.${activeNavMeta.id}`) : t(`role.${activeRole}`)}
                </h1>
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-end gap-1.5 shrink-0">
              {/* Scope selectors strictly bound to active portal role */}
              {activeRole === 'vendor_admin' && (
                <>
                  <label className="hidden xl:inline-flex items-center gap-1 text-[11px] text-slate-400">
                    <span>{t('common.activeClientFilter')}</span>
                    <select
                      aria-label="Active client filter"
                      value={selectedClientId}
                      onChange={(e) => setSelectedClientId(e.target.value)}
                      className="max-w-[132px] truncate px-2 py-1.5 text-xs bg-[#0F172A] border border-slate-700 rounded-md text-slate-100 focus:outline-none focus:border-[#1E8FBC]"
                    >
                      <option value="all">
                        {t('common.allClients', { count: activeTenant.clients.length })}
                      </option>
                      {activeTenant.clients.map((c) => (
                        <option key={c.clientId} value={c.clientId}>
                          {c.clientCode} — {c.clientName}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="hidden xl:inline-flex items-center gap-1 text-[11px] text-slate-400">
                    <span>{t('common.activeSubFilter')}</span>
                    <select
                      aria-label="Active subcontractor filter"
                      value={selectedSubcontractorId}
                      onChange={(e) => setSelectedSubcontractorId(e.target.value)}
                      className="max-w-[132px] truncate px-2 py-1.5 text-xs bg-[#0F172A] border border-slate-700 rounded-md text-slate-100 focus:outline-none focus:border-[#1E8FBC]"
                    >
                      <option value="all">
                        {t('common.allVendors', { count: activeTenant.subcontractors.length })}
                      </option>
                      {activeTenant.subcontractors.map((s) => (
                        <option key={s.subcontractorId} value={s.subcontractorId}>
                          {s.vendorCode} — {s.vendorName}
                        </option>
                      ))}
                    </select>
                  </label>
                  {(selectedClientId !== 'all' || selectedSubcontractorId !== 'all') && (
                    <button
                      type="button"
                      onClick={() => {
                        setSelectedClientId('all');
                        setSelectedSubcontractorId('all');
                      }}
                      className="hidden xl:inline-flex items-center px-2 py-1.5 text-[11px] font-medium text-amber-200 border border-amber-700/60 bg-amber-950/40 hover:bg-amber-900/50 rounded-md whitespace-nowrap"
                    >
                      {t('matrix.resetFilters')}
                    </button>
                  )}
                </>
              )}

              {/* Global Role-Scoped Quick-Add (+) Menu */}
              <div className="relative">
                <button
                  type="button"
                  aria-expanded={quickAddOpen}
                  aria-label={t('quickAdd.title')}
                  title={t('quickAdd.title')}
                  onClick={() => setQuickAddOpen((v) => !v)}
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-semibold text-white rounded-md border border-sky-500/60 bg-sky-700/80 hover:bg-sky-600 whitespace-nowrap"
                >
                  <Plus className="w-3.5 h-3.5" aria-hidden="true" />
                  <span className="hidden md:inline">{t('quickAdd.button')}</span>
                </button>
                {quickAddOpen && (
                  <div
                    role="menu"
                    aria-label={t('quickAdd.title')}
                    className="absolute end-0 mt-1.5 z-50 w-64 rounded-lg border border-slate-700 bg-[#0B1120] p-2 shadow-2xl space-y-1 text-xs"
                  >
                    <div className="px-2.5 py-1.5 border-b border-slate-800 flex items-center justify-between">
                      <span className="font-semibold text-slate-200">{t('quickAdd.title')}</span>
                      <button
                        type="button"
                        onClick={() => setQuickAddOpen(false)}
                        aria-label={t('common.close')}
                        className="text-slate-400 hover:text-white"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    </div>
                    {(activeRole === 'vendor_admin' || activeRole === 'client_portal') && (
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setActiveTab('facilities');
                          setQuickAddOpen(false);
                        }}
                        className="w-full text-start px-2.5 py-2 rounded hover:bg-slate-800 text-slate-200 flex items-center gap-2"
                      >
                        <Building2 className="w-3.5 h-3.5 text-sky-400 shrink-0" aria-hidden="true" />
                        <span>{t('quickAdd.facilityBudget')}</span>
                      </button>
                    )}
                    {activeRole === 'vendor_admin' && (
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setActiveTab('sub-rate-card');
                          setQuickAddOpen(false);
                        }}
                        className="w-full text-start px-2.5 py-2 rounded hover:bg-slate-800 text-slate-200 flex items-center gap-2"
                      >
                        <Truck className="w-3.5 h-3.5 text-amber-400 shrink-0" aria-hidden="true" />
                        <span>{t('quickAdd.subRateLine')}</span>
                      </button>
                    )}
                    {(activeRole === 'vendor_admin' || activeRole === 'water_source_portal') && (
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setActiveTab(activeRole === 'vendor_admin' ? 'control-plane' : 'source-home');
                          setQuickAddOpen(false);
                        }}
                        className="w-full text-start px-2.5 py-2 rounded hover:bg-slate-800 text-slate-200 flex items-center gap-2"
                      >
                        <Droplets className="w-3.5 h-3.5 text-cyan-400 shrink-0" aria-hidden="true" />
                        <span>{t('quickAdd.waterSource')}</span>
                      </button>
                    )}
                    {(activeRole === 'vendor_admin' ||
                      activeRole === 'client_portal' ||
                      activeRole === 'subcontractor_portal') && (
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setActiveTab('waybill-log');
                          setQuickAddOpen(false);
                        }}
                        className="w-full text-start px-2.5 py-2 rounded hover:bg-slate-800 text-slate-200 flex items-center gap-2"
                      >
                        <ClipboardList className="w-3.5 h-3.5 text-emerald-400 shrink-0" aria-hidden="true" />
                        <span>{t('quickAdd.waybillDelivery')}</span>
                      </button>
                    )}
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setActiveTab('forms');
                        setQuickAddOpen(false);
                      }}
                      className="w-full text-start px-2.5 py-2 rounded hover:bg-slate-800 text-slate-200 flex items-center gap-2"
                    >
                      <FileText className="w-3.5 h-3.5 text-violet-400 shrink-0" aria-hidden="true" />
                      <span>{t('quickAdd.officialForm')}</span>
                    </button>
                    <div className="border-t border-slate-800 pt-1 mt-1">
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => openImportHub(t('wb.title'))}
                        className="w-full text-start px-2.5 py-2 rounded hover:bg-emerald-950/60 text-emerald-300 font-medium flex items-center gap-2"
                      >
                        <Upload className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                        <span>{t('actionBar.importCsvXlsx')}</span>
                      </button>
                    </div>
                  </div>
                )}
              </div>

              <button
                type="button"
                onClick={() => setCommandPaletteOpen(true)}
                aria-label={t('common.commandPalette')}
                className="hidden sm:inline-flex items-center gap-1 px-2 py-1.5 text-xs text-slate-300 hover:text-white border border-slate-800 hover:border-slate-700 rounded-md whitespace-nowrap"
                title="Ctrl/Cmd + K"
              >
                <Search className="w-3.5 h-3.5" aria-hidden="true" />
                <span className="dir-ltr text-[10px] text-slate-400">⌘K</span>
              </button>

              <LanguageSwitcher compact />

              <button
                type="button"
                onClick={() => {
                  setProfileDrawerTab('profile');
                  setProfileDrawerOpen(true);
                }}
                aria-label={t('common.profileSecurity')}
                title={t('common.profileSecurity')}
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs text-slate-200 hover:text-white border border-slate-700 hover:border-slate-500 rounded-md whitespace-nowrap"
              >
                <UserCircle2 className="w-3.5 h-3.5 text-teal-400" aria-hidden="true" />
                <span className="hidden lg:inline">{t('common.profileSecurity')}</span>
              </button>

              <button
                type="button"
                onClick={() => setExcelModalOpen(true)}
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-white rounded-md whitespace-nowrap"
                style={{ backgroundColor: 'var(--brand-primary)' }}
              >
                <FileSpreadsheet className="w-3.5 h-3.5" aria-hidden="true" />
                <span className="hidden sm:inline">{t('common.excelSync')}</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  void handleLogout();
                }}
                className="hidden md:inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs text-slate-300 hover:text-white border border-slate-800 hover:border-slate-700 rounded-md whitespace-nowrap"
              >
                {INITIAL_STRICT_AUTH ? t('vendorLogin.signOut') : t('common.backHome')}
              </button>
            </div>
          </header>

          <main className="flex-1 w-full max-w-[1440px] mx-auto px-4 sm:px-8 py-6 space-y-6">
            <WorkspaceErrorBoundary
              key={`err-${activeTab}-${activeRole}`}
              sectionLabel={activeTab}
              title={t('errorBoundary.title')}
              subtitle={t('errorBoundary.subtitle')}
              recoverLabel={t('errorBoundary.recover')}
              onRecover={() => setHydrationTick((n) => n + 1)}
            >
            {/* Optional Dev-Only 5-Portal Walkthrough Bar (hidden by default) */}
            {SHOW_WALKTHROUGH && (
              <div
                role="region"
                aria-label="Demo portal walkthrough"
                className="print:hidden rounded-lg border border-slate-800 bg-[#0F172A]/90 px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2"
              >
                <span className="text-[11px] font-medium text-slate-400">
                  Dev Walkthrough (clears session between portals):
                </span>
                <div className="flex flex-wrap items-center gap-1.5">
                  {(
                    [
                      { role: 'vendor_admin', label: '1. Vendor Admin' },
                      { role: 'water_source_portal', label: '2. Water Source' },
                      { role: 'subcontractor_portal', label: '3. Subcontractor' },
                      { role: 'client_portal', label: '4. Client' },
                      { role: 'beneficiary_portal', label: '5. Beneficiary' },
                    ] as { role: WtsPortalRole; label: string }[]
                  ).map((step) => {
                    const isCurrent = activeRole === step.role;
                    return (
                      <button
                        key={step.role}
                        type="button"
                        aria-pressed={isCurrent}
                        onClick={() => resetPortalState(step.role)}
                        className={`px-2.5 py-1 text-[11px] font-medium rounded-md transition-colors whitespace-nowrap ${isCurrent
                            ? 'text-white'
                            : 'bg-[#0B1120] border border-slate-800 text-slate-300 hover:text-white hover:border-slate-700'
                          }`}
                        style={isCurrent ? { backgroundColor: 'var(--brand-primary)' } : undefined}
                      >
                        {step.label}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
            {/* Offline / Degraded Field Queue Banner (field roles only) */}
            <OfflineQueueBanner
              tenantSlug={activeTenant.info.slug ?? activeScopeSlug}
              role={activeRole}
            />

            {/* Platform Announcements Targeted to This Tenant */}
            {tenantAnnouncements
              .filter((ann) => !dismissedAnnouncementIds.includes(ann.id))
              .map((ann) => (
                <div
                  key={ann.id}
                  role="status"
                  className={`print:hidden rounded-lg border px-4 py-3 flex items-start justify-between gap-3 text-xs ${ann.severity === 'maintenance'
                      ? 'border-red-800/80 bg-red-950/40 text-red-100'
                      : ann.severity === 'warning'
                        ? 'border-amber-700/80 bg-amber-950/40 text-amber-100'
                        : 'border-sky-800/80 bg-sky-950/40 text-sky-100'
                    }`}
                >
                  <div className="flex items-start gap-2.5 min-w-0">
                    <Megaphone className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
                    <div className="space-y-0.5 min-w-0">
                      <div className="font-semibold">{ann.title}</div>
                      <div className="opacity-90 leading-relaxed">{ann.message}</div>
                    </div>
                  </div>
                  {ann.dismissible && (
                    <button
                      type="button"
                      aria-label="Dismiss announcement"
                      onClick={() => {
                        const next = [...dismissedAnnouncementIds, ann.id];
                        setDismissedAnnouncementIds(next);
                        try {
                          window.localStorage.setItem('wts_dismissed_notices', JSON.stringify(next));
                        } catch {
                          // ignore storage errors
                        }
                      }}
                      className="opacity-75 hover:opacity-100 p-1 shrink-0"
                    >
                      <X className="w-4 h-4" />
                    </button>
                  )}
                </div>
              ))}

            {/* Subscription Billing Gate Banner (past_due or suspended) */}
            <BillingGateBanner
              status={activeTenant.info.subscriptionStatus}
              gracePeriodEndsAt={activeTenant.info.gracePeriodEndsAt}
              role={legacyRole}
              onGoToBilling={() => setActiveTab('billing')}
            />

            {/* Transient HTTP 402 Gate Alert */}
            {gateAlert && (
              <div
                role="alert"
                className="rounded-lg border border-red-800/80 bg-red-950/40 px-4 py-3 flex items-center justify-between gap-4 text-xs text-red-200"
              >
                <span>{gateAlert}</span>
                <button
                  type="button"
                  aria-label="Dismiss billing gate alert"
                  onClick={() => setGateAlert(null)}
                  className="text-red-300 hover:text-white p-1 shrink-0"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            )}

            {/* Self-Guiding Setup & Workflow Checklist (Role-Aware, Collapsible) */}
            <PortalGuidanceBar
              workspace={activeTenant}
              activeRole={activeRole}
              onNavigateTab={(tab) => setActiveTab(tab as PortalTab)}
              onOpenSyncHub={() => setExcelModalOpen(true)}
              onOpenImport={openImportHub}
            />

            {/* 5 ISOLATED PORTAL VIEWS */}
            {activeRole === 'vendor_admin' && activeTab === 'control-plane' && (
              <VendorControlPlane
                key={`cp-${activeTenant.info.slug}`}
                workspace={activeTenant}
                isWriteBlocked={isWriteBlocked}
                onCreateClient={handleCreateClient}
                onUpdateClient={handleUpdateClient}
                onDeactivateClient={handleDeactivateClient}
                onCreateSubcontractor={handleCreateSubcontractor}
                onUpdateSubcontractor={handleUpdateSubcontractor}
                onDeactivateSubcontractor={handleDeactivateSubcontractor}
                onCreateBeneficiaryHf={handleCreateBeneficiaryHf}
                onUpdateBeneficiaryHf={handleUpdateBeneficiaryHf}
                onDeactivateBeneficiaryHf={handleDeactivateBeneficiaryHf}
                onCreateWaterSource={handleCreateWaterSource}
                onUpdateWaterSource={handleUpdateWaterSource}
                onDeactivateWaterSource={handleDeactivateWaterSource}
                onCreateUser={handleCreatePortalUser}
                onToggleUserActive={handleToggleUserActive}
                onUpdateUserRoleScope={handleUpdatePortalUserRoleScope}
                onUpdateUserStatus={handleUpdatePortalUserStatus}
                onResetUserPassword={handleResetPortalUserPassword}
                onUpdateUserMfa={handleUpdatePortalUserMfa}
                onRevokeUserSessions={handleRevokePortalUserSessions}
                onFetchUserAuditLogs={handleFetchPortalUserAuditLogs}
                onDispatchTrip={handleDispatchTrip}
                onCloseCapa={handleCloseCapa}
                onReactivateSource={handleReactivateSource}
                onSettleEntry={handleSettleEntry}
                onCreateInvite={handleCreateInvite}
                onRevokeInvite={handleRevokeInvite}
                onResendInvite={handleResendInvite}
                onOpenPreviewInvite={handleOpenPreviewInvite}
                mediaAssets={activeVendorMedia}
                onChangeMediaAssets={(nextAssets) => {
                  const slug = activeTenant.info.slug ?? hostKey;
                  setVendorMediaBySlug((prev) => ({ ...prev, [slug]: nextAssets }));
                }}
                onMediaAudit={(action, resourceId, outcome, reason) =>
                  handlePortalAuditEvent({
                    action,
                    resourceType: 'tenant_media_assets',
                    resourceId,
                    outcome,
                    reason,
                  })
                }
                session={authSession}
                onSessionPatched={handleSessionPatched}
                onOpenImport={openImportHub}
              />
            )}

            {activeRole === 'water_source_portal' && activeTab === 'source-home' && (
              <WaterSourcePortal
                key={`src-${activeTenant.info.slug}-${boundSourceId}`}
                source={(activeTenant.waterSources ?? []).find((s) => s.id === boundSourceId)}
                qualityTests={activeTenant.waterQualityTests ?? []}
                dispatchTrips={activeTenant.dispatchTrips ?? []}
                isWriteBlocked={isWriteBlocked}
                session={authSession}
                onSessionPatched={handleSessionPatched}
                onSubmitLabTest={handleSubmitLabTest}
              />
            )}

            {activeRole === 'subcontractor_portal' && activeTab === 'subcontractor-home' && (
              <SubcontractorPortal
                key={`sub-${activeTenant.info.slug}-${boundSubcontractorId}`}
                subcontractor={activeTenant.subcontractors.find(
                  (s) => s.subcontractorId === boundSubcontractorId,
                )}
                tankers={activeTenant.fleetTankers ?? []}
                dispatchTrips={activeTenant.dispatchTrips ?? []}
                sources={activeTenant.waterSources ?? []}
                facilities={activeTenant.facilities}
                bankAccounts={activeTenant.bankAccounts ?? []}
                settlementLedger={activeTenant.settlementLedger ?? []}
                isWriteBlocked={isWriteBlocked}
                session={authSession}
                onSessionPatched={handleSessionPatched}
                onAddTanker={handleAddTanker}
                onSubmitF04F05Proof={handleSubmitF04F05Proof}
              />
            )}

            {activeRole === 'client_portal' && activeTab === 'client-home' && (
              <ClientPortal
                key={`cl-${activeTenant.info.slug}-${boundClientId}`}
                workspace={activeTenant}
                client={activeTenant.clients.find((c) => c.clientId === boundClientId)}
                contracts={activeTenant.contracts}
                facilities={activeTenant.facilities}
                waterSources={activeTenant.waterSources ?? []}
                qualityTests={activeTenant.waterQualityTests ?? []}
                monthlyPlans={activeTenant.monthlyPlans ?? []}
                dispatchTrips={activeTenant.dispatchTrips ?? []}
                beneficiaryUsers={activeTenant.users ?? []}
                bankAccounts={activeTenant.bankAccounts ?? []}
                settlementLedger={activeTenant.settlementLedger ?? []}
                portalInvites={activeTenant.portalInvites ?? []}
                isWriteBlocked={isWriteBlocked}
                session={authSession}
                onSessionPatched={handleSessionPatched}
                onReviewLabTest={handleReviewLabTest}
                onCreateBeneficiaryUser={(payload) =>
                  handleCreatePortalUser({
                    role: 'beneficiary_portal',
                    fullName: payload.fullName,
                    email: payload.email,
                    orgName:
                      activeTenant.facilities.find((f) => f.id === payload.beneficiaryId)?.name ??
                      'Beneficiary Facility',
                    clientId: payload.clientId,
                    beneficiaryId: payload.beneficiaryId,
                    generateTempPassword: payload.generateTempPassword ?? true,
                    mustChangePassword: payload.mustChangePassword ?? true,
                  })
                }
                onToggleGreenLight={handleToggleGreenLight}
                onCreateInvite={handleCreateInvite}
                onRevokeInvite={handleRevokeInvite}
                onResendInvite={handleResendInvite}
                onOpenPreviewInvite={handleOpenPreviewInvite}
              />
            )}

            {activeRole === 'beneficiary_portal' && activeTab === 'beneficiary-home' && (
              <BeneficiaryPortal
                key={`ben-${activeTenant.info.slug}-${boundBeneficiaryId}`}
                facility={activeTenant.facilities.find((f) => f.id === boundBeneficiaryId)}
                dispatchTrips={activeTenant.dispatchTrips ?? []}
                monthlyPlans={activeTenant.monthlyPlans ?? []}
                isWriteBlocked={isWriteBlocked}
                session={authSession}
                onSessionPatched={handleSessionPatched}
                onConfirmReceipt={handleBeneficiaryConfirmReceipt}
              />
            )}

            {/* Excel-Native Unified Workbook Workspace */}
            {activeTab === 'workbook' && (
              <WorkbookWorkspace
                key={`wb-${activeTenant.info.slug}-${activeRole}-${boundClientId}-${boundSubcontractorId}`}
                workspace={projectWorkspaceForScopedTools(activeTenant, {
                  role: activeRole,
                  clientId: boundClientId,
                  subcontractorId: boundSubcontractorId,
                  sourceId: boundSourceId,
                  beneficiaryId: boundBeneficiaryId,
                })}
                activeRole={activeRole}
                selectedClientId={
                  activeRole === 'client_portal' ? boundClientId : selectedClientId
                }
                selectedSubcontractorId={
                  activeRole === 'subcontractor_portal'
                    ? boundSubcontractorId
                    : selectedSubcontractorId
                }
                isWriteBlocked={isWriteBlocked}
                onAddFacility={handleAddFacility}
                onUpdateFacility={handleUpdateFacility}
                onUpsertDelivery={handleUpsertDelivery}
                onUpdateSubRate={(rateId, patch) => {
                  updateActiveTenant((cur) => ({
                    ...cur,
                    subcontractorRates: cur.subcontractorRates.map((r) =>
                      r.id === rateId ? { ...r, ...patch } : r,
                    ),
                  }));
                  notifyWorkspaceMutated(['rate_lines'], 'App.onUpdateSubRate');
                }}
                onOpenControlPanel={
                  activeRole === 'vendor_admin'
                    ? () => setActiveTab('control-plane')
                    : undefined
                }
                onOpenSyncHub={() => setExcelModalOpen(true)}
                onOpenImport={openImportHub}
                onRefreshWorkspace={() => setHydrationTick((n) => n + 1)}
              />
            )}

            {/* Printable / Exportable Role-Gated Business Forms (F-01 to F-09) */}
            {activeTab === 'forms' && (
              <OperationalFormsHub
                key={`forms-${activeTenant.info.slug}-${activeRole}`}
                workspace={activeTenant}
                scope={{
                  role: activeRole,
                  clientId: boundClientId,
                  subcontractorId: boundSubcontractorId,
                  sourceId: boundSourceId,
                  beneficiaryId: boundBeneficiaryId,
                }}
                onOpenImport={openImportHub}
                onNavigateTab={(tab) => {
                  const target = tab as PortalTab;
                  if (PORTAL_NAV_ITEMS.some((i) => i.id === target && i.roles.includes(activeRole))) {
                    setActiveTab(target);
                  }
                }}
                onLogExport={(formCode) =>
                  handlePortalAuditEvent({
                    action: 'form.export',
                    resourceType: 'operational_form',
                    resourceId: formCode,
                    outcome: 'allowed',
                    reason: `Exported ${formCode}.`,
                  })
                }
              />
            )}

            {/* 6 Restored Operational Tools (strictly DTO-projected per active role) */}
            {activeTab === 'dashboard' &&
              (activeRole === 'vendor_admin' ||
                activeRole === 'client_portal' ||
                activeRole === 'subcontractor_portal') && (
                <ExecutiveDashboard
                  key={`dash-${activeTenant.info.slug}-${activeRole}-${boundClientId}-${boundSubcontractorId}`}
                  workspace={projectWorkspaceForScopedTools(activeTenant, {
                    role: activeRole,
                    clientId: boundClientId,
                    subcontractorId: boundSubcontractorId,
                    sourceId: boundSourceId,
                    beneficiaryId: boundBeneficiaryId,
                  })}
                  role={legacyRole}
                  selectedClientId={
                    activeRole === 'client_portal' ? boundClientId : selectedClientId
                  }
                  selectedSubcontractorId={
                    activeRole === 'subcontractor_portal'
                      ? boundSubcontractorId
                      : selectedSubcontractorId
                  }
                  onChangeClientId={activeRole === 'vendor_admin' ? setSelectedClientId : undefined}
                  onChangeSubcontractorId={
                    activeRole === 'vendor_admin' ? setSelectedSubcontractorId : undefined
                  }
                  onUpsertDelivery={handleUpsertDelivery}
                  onAmendDelivery={handleAmendDeliveryLocal}
                  onSoftDeleteDelivery={handleSoftDeleteDeliveryLocal}
                  onRestoreDelivery={handleRestoreDeliveryLocal}
                  onUpdateFacility={handleUpdateFacility}
                  onResetFilters={() => {
                    setSelectedClientId('all');
                    setSelectedSubcontractorId('all');
                  }}
                  onOpenImport={openImportHub}
                  onNavigate={(tab) => {
                    const target = tab as PortalTab;
                    if (
                      PORTAL_NAV_ITEMS.some(
                        (i) => i.id === target && i.roles.includes(activeRole),
                      )
                    ) {
                      setActiveTab(target);
                    } else {
                      setActiveTab(defaultTabForRole(activeRole));
                    }
                  }}
                />
              )}

            {activeRole === 'vendor_admin' && activeTab === 'sub-rate-card' && (
              <FacilitiesAndRates
                key={`sub-rc-${activeTenant.info.slug}`}
                role={legacyRole}
                workspace={activeTenant}
                selectedClientId={selectedClientId}
                selectedSubcontractorId={selectedSubcontractorId}
                initialSubTab="sub-rates"
                onAddFacility={handleAddFacility}
                onUpdateFacility={handleUpdateFacility}
                onOpenImport={openImportHub}
                onResetFilters={() => {
                  setSelectedClientId('all');
                  setSelectedSubcontractorId('all');
                }}
              />
            )}

            {activeTab === 'matrix' &&
              (activeRole === 'vendor_admin' ||
                activeRole === 'client_portal' ||
                activeRole === 'subcontractor_portal') && (() => {
                  const projected = projectWorkspaceForScopedTools(activeTenant, {
                    role: activeRole,
                    clientId: boundClientId,
                    subcontractorId: boundSubcontractorId,
                    sourceId: boundSourceId,
                    beneficiaryId: boundBeneficiaryId,
                  });
                  return (
                    <DeliveryMatrix365
                      key={`matrix-${activeTenant.info.slug}-${activeRole}-${boundClientId}-${boundSubcontractorId}`}
                      workspace={projected}
                      facilities={projected.facilities}
                      deliveries={projected.deliveries}
                      role={legacyRole}
                      portalRole={activeRole}
                      selectedClientId={
                        activeRole === 'client_portal' ? boundClientId : selectedClientId
                      }
                      selectedSubcontractorId={
                        activeRole === 'subcontractor_portal'
                          ? boundSubcontractorId
                          : selectedSubcontractorId
                      }
                      isWriteBlocked={isWriteBlocked}
                      onUpsertDelivery={handleUpsertDelivery}
                      onImportDeliveries={handleImportDeliveries}
                      onVerifyDelivery={handleVerifyDelivery}
                      onTogglePodSigned={handleTogglePodSigned}
                      onAmendDelivery={handleAmendDeliveryLocal}
                      onSoftDeleteDelivery={handleSoftDeleteDeliveryLocal}
                      onRestoreDelivery={handleRestoreDeliveryLocal}
                      onResetFilters={() => {
                        setSelectedClientId('all');
                        setSelectedSubcontractorId('all');
                      }}
                      onOpenImport={openImportHub}
                      onNavigateToFacilities={
                        activeRole === 'vendor_admin' || activeRole === 'client_portal'
                          ? () => setActiveTab('facilities')
                          : undefined
                      }
                    />
                  );
                })()}

            {activeTab === 'periodic-reports' && (
              <PeriodicReports
                key={`rep-${activeTenant.info.slug}-${activeRole}`}
                workspace={activeTenant}
                scope={{
                  role: activeRole,
                  clientId: activeRole === 'client_portal' ? boundClientId : selectedClientId === 'all' ? undefined : selectedClientId,
                  subcontractorId: activeRole === 'subcontractor_portal' ? boundSubcontractorId : selectedSubcontractorId === 'all' ? undefined : selectedSubcontractorId,
                  sourceId: boundSourceId,
                  beneficiaryId: boundBeneficiaryId,
                }}
                onLogExport={(resourceId) =>
                  handlePortalAuditEvent({
                    action: 'report.export',
                    resourceType: 'periodic_report',
                    resourceId,
                    outcome: 'allowed',
                    reason: `Exported ${resourceId}.`,
                  })
                }
                onUpsertDelivery={handleUpsertDelivery}
                onAmendDelivery={handleAmendDeliveryLocal}
                onSoftDeleteDelivery={handleSoftDeleteDeliveryLocal}
                onRestoreDelivery={handleRestoreDeliveryLocal}
                onResetFilters={() => {
                  setSelectedClientId('all');
                  setSelectedSubcontractorId('all');
                }}
                onOpenImport={openImportHub}
                onNavigateTab={(tab) => {
                  const target = tab as PortalTab;
                  if (PORTAL_NAV_ITEMS.some((i) => i.id === target && i.roles.includes(activeRole))) {
                    setActiveTab(target);
                  }
                }}
              />
            )}

            {activeTab === 'waybill-log' && (
              <WaybillTripLog
                key={`wb-${activeTenant.info.slug}-${activeRole}`}
                workspace={activeTenant}
                scope={{
                  role: activeRole,
                  clientId: activeRole === 'client_portal' ? boundClientId : selectedClientId === 'all' ? undefined : selectedClientId,
                  subcontractorId: activeRole === 'subcontractor_portal' ? boundSubcontractorId : selectedSubcontractorId === 'all' ? undefined : selectedSubcontractorId,
                  sourceId: boundSourceId,
                  beneficiaryId: boundBeneficiaryId,
                }}
                onUpsertDelivery={handleUpsertDelivery}
                onOpenImport={openImportHub}
                onLogExport={(resourceId) =>
                  handlePortalAuditEvent({
                    action: 'waybill.export',
                    resourceType: 'waybill_log',
                    resourceId,
                    outcome: 'allowed',
                    reason: `Exported ${resourceId}.`,
                  })
                }
              />
            )}

            {activeTab === 'year-calendar' && (
              <YearCalendar
                key={`cal-${activeTenant.info.slug}-${activeRole}`}
                workspace={activeTenant}
                scope={{
                  role: activeRole,
                  clientId: activeRole === 'client_portal' ? boundClientId : selectedClientId === 'all' ? undefined : selectedClientId,
                  subcontractorId: activeRole === 'subcontractor_portal' ? boundSubcontractorId : selectedSubcontractorId === 'all' ? undefined : selectedSubcontractorId,
                  sourceId: boundSourceId,
                  beneficiaryId: boundBeneficiaryId,
                }}
                onUpsertDelivery={handleUpsertDelivery}
                onAmendDelivery={handleAmendDeliveryLocal}
                onSoftDeleteDelivery={handleSoftDeleteDeliveryLocal}
                onRestoreDelivery={handleRestoreDeliveryLocal}
              />
            )}

            {activeRole === 'vendor_admin' && activeTab === 'data-control' && (
              <DataControlPanel
                key={`dc-${activeTenant.info.slug}`}
                tenantSlug={activeTenant.info.slug || 'default'}
              />
            )}

            {activeTab === 'evidence-vault' && (
              <EvidenceVaultPanel
                key={`vault-${activeTenant.info.slug}-${activeRole}`}
                role={activeRole}
                tenantSlug={activeTenant.info.slug || 'default'}
                boundClientId={activeRole === 'client_portal' ? boundClientId : undefined}
                boundSubcontractorId={activeRole === 'subcontractor_portal' ? boundSubcontractorId : undefined}
                boundSourceId={activeRole === 'water_source_portal' ? boundSourceId : undefined}
                boundBeneficiaryId={activeRole === 'beneficiary_portal' ? boundBeneficiaryId : undefined}
              />
            )}

            {(activeRole === 'vendor_admin' || activeRole === 'client_portal') && activeTab === 'facilities' && (
              <FacilitiesAndRates
                key={`fac-${activeTenant.info.slug}`}
                role={legacyRole}
                workspace={activeTenant}
                selectedClientId={selectedClientId}
                selectedSubcontractorId={selectedSubcontractorId}
                onAddFacility={handleAddFacility}
                onUpdateFacility={handleUpdateFacility}
                onOpenImport={openImportHub}
                onResetFilters={() => {
                  setSelectedClientId('all');
                  setSelectedSubcontractorId('all');
                }}
              />
            )}

            {activeTab === 'settings' && (
              <SettingsControlPanel
                role={activeRole}
                tenantSlug={activeTenant.info.slug || 'default'}
                orgName={activeTenant.branding.displayName}
              />
            )}

            {activeTab === 'account' && (
              <PortalAccountPanel
                key={`acct-${activeTenant.info.slug}-${activeRole}`}
                session={authSession}
                activeRole={activeRole}
                orgName={authSession?.orgName || activeTenant.branding.displayName}
                isWriteBlocked={isWriteBlocked}
                onSessionPatched={handleSessionPatched}
              />
            )}

            {activeRole === 'vendor_admin' && activeTab === 'client-invoices' && (
              <InvoicingModule
                key={`cl-inv-${activeTenant.info.slug}`}
                mode="client"
                role={legacyRole}
                workspace={activeTenant}
                selectedClientId={selectedClientId}
                selectedSubcontractorId={selectedSubcontractorId}
                onChangeMode={(nextMode) =>
                  setActiveTab(nextMode === 'client' ? 'client-invoices' : 'sub-invoices')
                }
                isWriteBlocked={isWriteBlocked}
                onGenerateClientInvoice={handleGenerateClientInvoice}
                onUpdateClientInvoiceStatus={handleUpdateClientInvoiceStatus}
                onSubmitSubInvoice={handleSubmitSubInvoice}
                onReviewSubInvoice={handleReviewSubInvoice}
                onRecordPayment={handleRecordPayment}
                onDecidePayment={handleDecidePayment}
                onNavigate={(tab) => setActiveTab(tab as PortalTab)}
              />
            )}

            {activeRole === 'vendor_admin' && activeTab === 'sub-invoices' && (
              <InvoicingModule
                key={`sub-inv-${activeTenant.info.slug}`}
                mode="subcontractor"
                role={legacyRole}
                workspace={activeTenant}
                selectedClientId={selectedClientId}
                selectedSubcontractorId={selectedSubcontractorId}
                onChangeMode={(nextMode) =>
                  setActiveTab(nextMode === 'client' ? 'client-invoices' : 'sub-invoices')
                }
                isWriteBlocked={isWriteBlocked}
                onGenerateClientInvoice={handleGenerateClientInvoice}
                onUpdateClientInvoiceStatus={handleUpdateClientInvoiceStatus}
                onSubmitSubInvoice={handleSubmitSubInvoice}
                onReviewSubInvoice={handleReviewSubInvoice}
                onRecordPayment={handleRecordPayment}
                onDecidePayment={handleDecidePayment}
                onNavigate={(tab) => setActiveTab(tab as PortalTab)}
              />
            )}

            {activeRole === 'vendor_admin' && activeTab === 'accounting-gl' && (
              <AccountingHub />
            )}

            {activeRole === 'vendor_admin' && activeTab === 'branding' && (
              <AdminBrandingSettings
                key={`brand-${activeTenant.info.slug}`}
                branding={activeTenant.branding}
                subdomain={
                  activeTenant.info.subdomain ??
                  `${activeTenant.info.slug ?? 'tenant'}.${CONFIGURED_ROOT_DOMAIN}`
                }
                onSaveBranding={handleSaveBranding}
              />
            )}

            {activeRole === 'vendor_admin' && activeTab === 'billing' && (
              <AdminBillingPage
                key={`bill-${activeTenant.info.slug}`}
                workspace={activeTenant}
                onSubmitPlatformPayment={handleSubmitPlatformPayment}
              />
            )}
            {activeTab === 'chat' && (
              <ScopedChatHub
                tenantSlug={activeScopeSlug}
                brandName={activeTenant.branding.displayName}
                activeRole={activeRole}
                threads={
                  chatThreadsBySlug[activeScopeSlug] ??
                  createSeedChatThreads(activeScopeSlug, activeTenant.branding.displayName)
                }
                onUpdateThreads={(next) =>
                  setChatThreadsBySlug((prev) => ({ ...prev, [activeScopeSlug]: next }))
                }
                onAudit={(action, resourceId, outcome, reason) =>
                  handlePortalAuditEvent({
                    action,
                    resourceType: 'chat',
                    resourceId,
                    outcome,
                    reason,
                  })
                }
              />
            )}

            {activeRole === 'vendor_admin' && activeTab === 'comms' && (
              <CommsAndWebhooksHub
                tenantSlug={activeScopeSlug}
                activeRole={activeRole}
                quietHoursEnabled={Boolean(activeUserProfile.notifications.quietHoursEnabled)}
                commsLogs={commsLogsBySlug[activeScopeSlug] ?? []}
                shareLinks={shareLinksBySlug[activeScopeSlug] ?? []}
                webhooks={webhooksBySlug[activeScopeSlug] ?? []}
                webhookDeliveries={webhookDeliveriesBySlug[activeScopeSlug] ?? []}
                escalationRules={escalationRulesBySlug[activeScopeSlug] ?? DEFAULT_ESCALATION_RULES}
                onUpdateCommsLogs={(next) =>
                  setCommsLogsBySlug((prev) => ({ ...prev, [activeScopeSlug]: next }))
                }
                onUpdateShareLinks={(next) =>
                  setShareLinksBySlug((prev) => ({ ...prev, [activeScopeSlug]: next }))
                }
                onUpdateWebhooks={(next) =>
                  setWebhooksBySlug((prev) => ({ ...prev, [activeScopeSlug]: next }))
                }
                onUpdateWebhookDeliveries={(next) =>
                  setWebhookDeliveriesBySlug((prev) => ({ ...prev, [activeScopeSlug]: next }))
                }
                onUpdateEscalationRules={(next) =>
                  setEscalationRulesBySlug((prev) => ({ ...prev, [activeScopeSlug]: next }))
                }
                onEmitEscalationChat={(rule) => {
                  const current =
                    chatThreadsBySlug[activeScopeSlug] ??
                    createSeedChatThreads(activeScopeSlug, activeTenant.branding.displayName);
                  const first = current[0];
                  if (!first) return;
                  const escalationMsg: ChatThread['messages'][number] = {
                    id: `esc-${Date.now()}`,
                    threadId: first.id,
                    senderRole: 'vendor_admin' as WtsPortalRole,
                    senderLabel: 'Escalation Engine',
                    body:
                      locale === 'ar'
                        ? `تصعيد تلقائي: ${rule.labelAr}`
                        : `Automated escalation: ${rule.labelEn}`,
                    messageType: 'escalation' as const,
                    deliveryState: 'delivered' as const,
                    readByRoles: ['vendor_admin' as WtsPortalRole],
                    isCompliancePinned: true,
                    attachments: [],
                    revisions: [],
                    createdAt: new Date().toISOString(),
                  };
                  setChatThreadsBySlug((prev) => ({
                    ...prev,
                    [activeScopeSlug]: current.map((t) =>
                      t.id === first.id
                        ? { ...t, updatedAt: escalationMsg.createdAt, messages: [...t.messages, escalationMsg] }
                        : t,
                    ),
                  }));
                }}
                onAudit={(action, resourceId, outcome, reason) =>
                  handlePortalAuditEvent({
                    action,
                    resourceType: 'comms_webhooks',
                    resourceId,
                    outcome,
                    reason,
                  })
                }
              />
            )}
            </WorkspaceErrorBoundary>
          </main>
        </div>

        {/* Global Firewall-Safe Excel Round-Trip Modal */}
        {excelModalOpen && (
          <ExcelRoundTripModal
            workspace={activeTenant}
            role={legacyRole}
            portalRole={activeRole}
            initialProfile={excelInitialProfile}
            entityHint={excelEntityHint}
            selectedClientId={activeRole === 'client_portal' ? boundClientId : selectedClientId}
            selectedSubcontractorId={
              activeRole === 'subcontractor_portal' ? boundSubcontractorId : selectedSubcontractorId
            }
            selectedSourceId={boundSourceId}
            selectedBeneficiaryId={boundBeneficiaryId}
            isWriteBlocked={isWriteBlocked}
            onImportDeliveries={handleImportDeliveries}
            onImportBudgetLines={async (lines: ParsedBudgetLineRow[]) => {
              const clientIdTarget =
                activeRole === 'client_portal'
                  ? boundClientId
                  : selectedClientId !== 'all'
                    ? selectedClientId
                    : activeTenant.clients[0]?.clientId;
              for (const line of lines) {
                const matchedLta =
                  LTA_RATES_28.find(
                    (r) =>
                      r.lookupKey.toLowerCase() === line.hubDestination.toLowerCase() ||
                      r.destination.toLowerCase() ===
                      (line.hubDestination.split('|')[1] ?? line.hubDestination).trim().toLowerCase(),
                  ) ?? LTA_RATES_28[0];

                if (INITIAL_STRICT_AUTH && authSession) {
                  await persistTenantMutation('/api/workbooks/v9/budget-lines', 'POST', {
                    client_id: clientIdTarget || undefined,
                    facility_name: line.facilityName,
                    lta_rate_id: matchedLta.id,
                    hub_destination: line.hubDestination,
                    monthly_liters: line.monthlyLiters,
                    duration_months: line.durationMonths,
                    ...(activeRole === 'vendor_admin'
                      ? {
                        km_asphalt: line.kmAsphalt,
                        km_non_asphalt: line.kmNonAsphalt,
                        km_pumpy: line.kmPumpy,
                      }
                      : {}),
                  });
                }

                updateActiveTenant((cur) => {
                  const exists = cur.facilities.find(
                    (f) => f.name.trim().toLowerCase() === line.facilityName.trim().toLowerCase(),
                  );
                  if (exists) {
                    return {
                      ...cur,
                      facilities: cur.facilities.map((f) =>
                        f.id === exists.id
                          ? {
                            ...f,
                            hubFo: matchedLta.hubFo,
                            destination: matchedLta.destination,
                            ltaRateId: matchedLta.id,
                            monthlyLiters: line.monthlyLiters,
                            durationMonths: line.durationMonths,
                            kmAsphalt: activeRole === 'vendor_admin' ? line.kmAsphalt : f.kmAsphalt,
                            kmNonAsphalt:
                              activeRole === 'vendor_admin' ? line.kmNonAsphalt : f.kmNonAsphalt,
                            kmPumpy: activeRole === 'vendor_admin' ? line.kmPumpy : f.kmPumpy,
                          }
                          : f,
                      ),
                    };
                  }
                  const nextId = cur.facilities.reduce((m, f) => Math.max(m, f.id), 0) + 1;
                  return {
                    ...cur,
                    facilities: [
                      ...cur.facilities,
                      {
                        id: nextId,
                        name: line.facilityName,
                        clientId: clientIdTarget,
                        hubFo: matchedLta.hubFo,
                        destination: matchedLta.destination,
                        ltaRateId: matchedLta.id,
                        monthlyLiters: line.monthlyLiters,
                        durationMonths: line.durationMonths,
                        kmAsphalt: activeRole === 'vendor_admin' ? line.kmAsphalt : 0,
                        kmNonAsphalt: activeRole === 'vendor_admin' ? line.kmNonAsphalt : 0,
                        kmPumpy: activeRole === 'vendor_admin' ? line.kmPumpy : 0,
                        isActive: true,
                      },
                    ],
                  };
                });
              }
            }}
            onImportMonthlyPlans={handleImportMonthlyPlans}
            onImportWaterQualityTests={handleImportWaterQualityTests}
            onImportBeneficiaryReceipts={handleImportBeneficiaryReceipts}
            onGlobalSyncRefresh={async () => {
              setHydrationTick((n) => n + 1);
            }}
            onAuditEvent={(ev) =>
              handlePortalAuditEvent({
                action: ev.action,
                resourceType: 'excel_adapter',
                resourceId: ev.dataset,
                outcome: ev.outcome,
                reason: ev.reason,
              })
            }
            onClose={() => {
              setExcelModalOpen(false);
              setExcelInitialProfile('generic_wts');
            }}
          />
        )}

        {/* Forced Password Change Gate when must_change_password = TRUE */}
        {INITIAL_STRICT_AUTH && authSession?.mustChangePassword && (
          <div
            role="dialog"
            aria-modal="true"
            className="fixed inset-0 z-[70] flex items-center justify-center bg-slate-950/90 backdrop-blur-md p-4"
          >
            <div className="w-full max-w-md rounded-xl border border-amber-700/70 bg-[#0F172A] p-6 space-y-4 text-start shadow-2xl">
              <div className="space-y-1">
                <div className="text-xs font-mono text-amber-300 dir-ltr">{authSession.email}</div>
                <h2 className="text-lg font-semibold text-slate-50">{t('auth.forcePwTitle')}</h2>
                <p className="text-xs text-slate-400">{t('auth.forcePwSubtitle')}</p>
              </div>
              <form
                onSubmit={async (e) => {
                  e.preventDefault();
                  setForcePwError(null);
                  if (!forcePwCurrent || !forcePwNew) {
                    setForcePwError(t('vendorLogin.errorRequired'));
                    return;
                  }
                  if (forcePwNew !== forcePwConfirm) {
                    setForcePwError(
                      locale === 'ar' ? 'تأكيد كلمة المرور غير متطابق.' : 'Password confirmation does not match.',
                    );
                    return;
                  }
                  setForcePwSubmitting(true);
                  try {
                    const res = await changePasswordOnBackend({
                      currentPassword: forcePwCurrent,
                      newPassword: forcePwNew,
                      signOutOtherDevices: true,
                    });
                    if (!res.ok) {
                      setForcePwError(localizeAuthError(res.status, res.error, locale));
                      return;
                    }
                    setForcePwCurrent('');
                    setForcePwNew('');
                    setForcePwConfirm('');
                    setAuthSession((prev) =>
                      prev
                        ? {
                          ...prev,
                          mustChangePassword: false,
                          sessionVersion: res.sessionVersion ?? (prev.sessionVersion ?? 1) + 1,
                        }
                        : prev,
                    );
                  } finally {
                    setForcePwSubmitting(false);
                  }
                }}
                className="space-y-3 text-xs"
              >
                <div className="space-y-1">
                  <label className="text-slate-300 font-medium">{t('auth.forcePwCurrentLabel')}</label>
                  <input
                    type="password"
                    dir="ltr"
                    required
                    value={forcePwCurrent}
                    onChange={(e) => setForcePwCurrent(e.target.value)}
                    className="w-full px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100 text-start"
                  />
                </div>
                <div className="space-y-1">
                  <label className="text-slate-300 font-medium">{t('auth.newPasswordLabel')}</label>
                  <input
                    type="password"
                    dir="ltr"
                    required
                    minLength={12}
                    value={forcePwNew}
                    onChange={(e) => setForcePwNew(e.target.value)}
                    placeholder={t('users.field.customPasswordPlaceholder')}
                    className="w-full px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100 text-start"
                  />
                </div>
                <div className="space-y-1">
                  <label className="text-slate-300 font-medium">{t('auth.confirmPasswordLabel')}</label>
                  <input
                    type="password"
                    dir="ltr"
                    required
                    minLength={12}
                    value={forcePwConfirm}
                    onChange={(e) => setForcePwConfirm(e.target.value)}
                    className="w-full px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100 text-start"
                  />
                </div>
                {forcePwError && (
                  <p role="alert" className="rounded border border-red-900/70 bg-red-950/50 px-3 py-2 text-red-200">
                    {forcePwError}
                  </p>
                )}
                <div className="flex items-center justify-between gap-2 pt-2">
                  <button
                    type="button"
                    onClick={() => void handleLogout()}
                    className="px-3 py-2 rounded border border-slate-700 text-slate-300 hover:bg-slate-800"
                  >
                    {t('vendorLogin.signOut')}
                  </button>
                  <button
                    type="submit"
                    disabled={forcePwSubmitting}
                    className="px-4 py-2 rounded font-medium text-white disabled:opacity-60"
                    style={{ backgroundColor: 'var(--brand-primary)' }}
                  >
                    {t('auth.forcePwSubmit')}
                  </button>
                </div>
              </form>
            </div>
          </div>
        )}

        {/* User Profile, Password Reset, TOTP MFA & Glass Theme Drawer (all portals) */}
        <ProfileSecurityDrawer
          open={profileDrawerOpen}
          onClose={() => setProfileDrawerOpen(false)}
          initialTab={profileDrawerTab}
          profile={activeUserProfile}
          mfaEnabled={Boolean(authSession?.mfaEnabled)}
          requireMfa={Boolean(authSession?.requireMfa)}
          onMfaStatusChange={(enabled) => {
            setAuthSession((prev) => (prev ? { ...prev, mfaEnabled: enabled } : prev));
          }}
          onSaveProfile={(nextProfile) => {
            saveLocalUserProfile(nextProfile);
            setProfileVersion((v) => v + 1);
          }}
          themePref={activeThemePref}
          tenantDefaultColors={{
            primary: activeTenant.branding.primaryColor,
            secondary: activeTenant.branding.secondaryColor,
            accent: activeTenant.branding.accentColor,
          }}
          onChangeThemePref={(nextPref) => {
            saveUserThemePreference(activeScopeSlug, activeUserScopeId, nextPref);
            setThemePrefVersion((v) => v + 1);
          }}
          onAudit={(action, resourceId, outcome, reason) =>
            handlePortalAuditEvent({
              action,
              resourceType: 'user_profiles',
              resourceId,
              outcome,
              reason,
            })
          }
        />

        {/* Role-Scoped Command Palette (Ctrl/Cmd+K) */}
        <CommandPalette
          open={commandPaletteOpen}
          onClose={() => setCommandPaletteOpen(false)}
          actions={[
            ...visibleNavItems.map<CommandPaletteAction>((item) => ({
              id: `nav-${item.id}`,
              labelEn: t(`nav.${item.id}`),
              labelAr: t(`nav.${item.id}`),
              groupEn: item.group,
              groupAr: item.group,
              keywords: item.label,
              onSelect: () => setActiveTab(item.id),
            })),
            {
              id: 'act-profile',
              labelEn: 'Profile & Account Settings',
              labelAr: 'الملف الشخصي وإعدادات الحساب',
              groupEn: 'Account',
              groupAr: 'الحساب',
              onSelect: () => {
                setProfileDrawerTab('profile');
                setProfileDrawerOpen(true);
              },
            },
            {
              id: 'act-security',
              labelEn: 'Password & Self-Service Reset',
              labelAr: 'كلمة المرور وإعادة التعيين',
              groupEn: 'Account',
              groupAr: 'الحساب',
              onSelect: () => {
                setProfileDrawerTab('security');
                setProfileDrawerOpen(true);
              },
            },
            {
              id: 'act-theme',
              labelEn: 'Glass Theme & Personal Colors',
              labelAr: 'المظهر الزجاجي والألوان الشخصية',
              groupEn: 'Appearance',
              groupAr: 'المظهر',
              onSelect: () => {
                setProfileDrawerTab('theme');
                setProfileDrawerOpen(true);
              },
            },
            {
              id: 'act-lang',
              labelEn: locale === 'en' ? 'Switch Language to Arabic' : 'Switch Language to English',
              labelAr: locale === 'en' ? 'تبديل اللغة إلى العربية' : 'تبديل اللغة إلى الإنجليزية',
              groupEn: 'Preferences',
              groupAr: 'التفضيلات',
              onSelect: () => setLocale(locale === 'en' ? 'ar' : 'en'),
            },
            {
              id: 'act-excel',
              labelEn: 'Open Excel Round-Trip Sync',
              labelAr: 'فتح مزامنة إكسل',
              groupEn: 'Tools',
              groupAr: 'الأدوات',
              onSelect: () => setExcelModalOpen(true),
            },
          ]}
        />
      </div>
    </div>
  );
}
