/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useMemo, useState } from 'react';
import {
  Building2,
  CalendarDays,
  CreditCard,
  FileSpreadsheet,
  LayoutDashboard,
  LogOut,
  Menu,
  Palette,
  Receipt,
  Shield,
  Truck,
  X,
} from 'lucide-react';
import { AdminBillingPage, AdminBrandingSettings } from './components/AdminBrandingAndBilling';
import { BillingGateBanner } from './components/BillingGateBanner';
import { DeliveryMatrix365 } from './components/DeliveryMatrix365';
import { ExecutiveDashboard } from './components/ExecutiveDashboard';
import { FacilitiesAndRates } from './components/FacilitiesAndRates';
import { InvoicingModule } from './components/InvoicingModule';
import { HostPreviewKey, LandingPage } from './components/LandingPage';
import { createInitialTenantDatasets } from './data/seedTenants';
import { applyBrandingObject, applyWhiteLabelTheme, fetchPublicTenantInfo } from './services/tenantTheme';
import {
  DailyDelivery,
  DeliveryStatus,
  HealthFacility,
  InvoicePayment,
  PaymentMethodCode,
  PortalRole,
  SubscriptionStatus,
  TenantBranding,
  TenantWorkspaceData,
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

type PortalTab =
  | 'dashboard'
  | 'matrix'
  | 'facilities'
  | 'client-invoices'
  | 'sub-invoices'
  | 'branding'
  | 'billing';

interface NavItem {
  id: PortalTab;
  label: string;
  icon: typeof LayoutDashboard;
  roles: PortalRole[];
}

const PORTAL_NAV_ITEMS: NavItem[] = [
  {
    id: 'dashboard',
    label: 'Executive Dashboard',
    icon: LayoutDashboard,
    roles: ['wac_admin', 'client_who', 'subcontractor'],
  },
  {
    id: 'matrix',
    label: '365-Day Delivery Matrix',
    icon: CalendarDays,
    roles: ['wac_admin', 'client_who', 'subcontractor'],
  },
  {
    id: 'facilities',
    label: 'Facilities & Rate Cards',
    icon: Building2,
    roles: ['wac_admin', 'client_who', 'subcontractor'],
  },
  {
    id: 'client-invoices',
    label: 'Client Invoices',
    icon: Receipt,
    roles: ['wac_admin', 'client_who'],
  },
  {
    id: 'sub-invoices',
    label: 'Subcontractor Invoices',
    icon: FileSpreadsheet,
    roles: ['wac_admin', 'subcontractor'],
  },
  {
    id: 'branding',
    label: 'White-Label Branding',
    icon: Palette,
    roles: ['wac_admin'],
  },
  {
    id: 'billing',
    label: 'Billing & Subscription',
    icon: CreditCard,
    roles: ['wac_admin'],
  },
];

function detectInitialHostKey(): HostPreviewKey {
  if (typeof window === 'undefined') return 'wac-ye';
  const params = new URLSearchParams(window.location.search);
  const queryHost = params.get('host');
  if (queryHost === 'root' || queryHost === 'wac-ye' || queryHost === 'demo') {
    return queryHost;
  }
  const hostname = window.location.hostname.toLowerCase();
  if (hostname === 'water-erp.online' || hostname === 'www.water-erp.online') {
    return 'root';
  }
  if (hostname.startsWith('demo.')) {
    return 'demo';
  }
  return 'wac-ye';
}

function detectInitialRole(): PortalRole | null {
  if (typeof window === 'undefined') return null;
  const params = new URLSearchParams(window.location.search);
  if (params.get('autostart') === '1') {
    const roleParam = params.get('role');
    if (roleParam === 'client_who' || roleParam === 'subcontractor') {
      return roleParam;
    }
    return 'wac_admin';
  }
  return null;
}

const ROLE_META: Record<PortalRole, { label: string; shortLabel: string; icon: typeof Shield }> = {
  wac_admin: { label: 'Tenant Admin', shortLabel: 'Admin', icon: Shield },
  client_who: { label: 'Client Portal (WHO)', shortLabel: 'Client', icon: Building2 },
  subcontractor: { label: 'Subcontractor Fleet', shortLabel: 'Fleet', icon: Truck },
};

export default function App() {
  const [datasets, setDatasets] = useState<Record<string, TenantWorkspaceData>>(() =>
    createInitialTenantDatasets(),
  );
  const [hostKey, setHostKey] = useState<HostPreviewKey>(() => detectInitialHostKey());
  const [activeRole, setActiveRole] = useState<PortalRole | null>(() => detectInitialRole());
  const [activeTab, setActiveTab] = useState<PortalTab>('dashboard');
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [gateAlert, setGateAlert] = useState<string | null>(null);
  const [logoError, setLogoError] = useState(false);

  const activeTenant: TenantWorkspaceData | null =
    hostKey === 'root' ? null : datasets[hostKey] ?? datasets['wac-ye'];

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
        faviconUrl: '/assets/wac_logo.png',
        isPlatformRoot: true,
      });
      return () => {
        cancelled = true;
      };
    }

    const localTenant = datasets[hostKey];
    if (localTenant) {
      applyBrandingObject(localTenant.branding);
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
      setActiveTab('dashboard');
    }
  }, [activeRole, activeTab]);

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

  function handleChangeHostKey(nextKey: HostPreviewKey) {
    setHostKey(nextKey);
    setActiveRole(null);
    setActiveTab('dashboard');
    setGateAlert(null);
    setMobileMenuOpen(false);
  }

  function handleEnterPortal(role: PortalRole) {
    setActiveRole(role);
    setActiveTab('dashboard');
    setGateAlert(null);
    setMobileMenuOpen(false);
  }

  // ---------------------------------------------------------------------------
  // Subdomain-Isolated Landing Page (Root Host OR Tenant Portal Launcher)
  // ---------------------------------------------------------------------------
  if (hostKey === 'root' || !activeTenant || !activeRole) {
    return (
      <LandingPage
        hostKey={hostKey}
        onChangeHostKey={handleChangeHostKey}
        activeTenant={activeTenant}
        onEnterPortal={handleEnterPortal}
      />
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
    } catch (err) {
      setGateAlert(err instanceof Error ? err.message : 'Verification blocked.');
    }
  }

  function handleAddFacility(facility: Omit<HealthFacility, 'id' | 'isActive'>) {
    setGateAlert(null);
    enforceBillingGate();
    updateActiveTenant((cur) => {
      const nextId = cur.facilities.reduce((m, f) => Math.max(m, f.id), 0) + 1;
      const newFacility: HealthFacility = { id: nextId, isActive: true, ...facility };
      const defaultSub = cur.subcontractorRates[0];
      const nextSubId = cur.subcontractorRates.reduce((m, r) => Math.max(m, r.id), 0) + 1;
      return {
        ...cur,
        facilities: [...cur.facilities, newFacility],
        subcontractorRates: [
          ...cur.subcontractorRates,
          {
            id: nextSubId,
            subcontractorId: defaultSub?.subcontractorId ?? 'sub-default',
            subcontractorName: defaultSub?.subcontractorName ?? 'Assigned Water Fleet',
            facilityId: nextId,
            waterCostM3: 0.75,
            asphaltKmRate: 0.5,
            nonAsphaltKmRate: 0.58,
            pumpyKmRate: 0.72,
          },
        ],
      };
    });
  }

  function handleGenerateClientInvoice(params: {
    periodStart: string;
    periodEnd: string;
    clientName: string;
    isCreditAdjustment: boolean;
    adjustmentReason?: string;
  }) {
    setGateAlert(null);
    enforceBillingGate();
    const created = generateClientInvoiceFromDeliveries({
      facilities: activeTenant!.facilities,
      deliveries: activeTenant!.deliveries,
      existingInvoices: activeTenant!.clientInvoices,
      periodStart: params.periodStart,
      periodEnd: params.periodEnd,
      clientName: params.clientName,
      invoicePrefix: activeTenant!.branding.invoicePrefixClient,
      isCreditAdjustment: params.isCreditAdjustment,
      adjustmentReason: params.adjustmentReason,
    });
    updateActiveTenant((cur) => ({
      ...cur,
      clientInvoices: [created, ...cur.clientInvoices],
    }));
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
  }

  function handleSubmitSubInvoice(params: {
    periodStart: string;
    periodEnd: string;
    waybillBundleRef?: string;
  }) {
    setGateAlert(null);
    enforceBillingGate();
    const defaultSub = activeTenant!.subcontractorRates[0];
    const created = generateSubcontractorInvoiceFromDeliveries({
      facilities: activeTenant!.facilities,
      deliveries: activeTenant!.deliveries,
      subcontractorRates: activeTenant!.subcontractorRates,
      existingInvoices: activeTenant!.subcontractorInvoices,
      subcontractorId: defaultSub?.subcontractorId ?? 'sub-amal',
      subcontractorName: defaultSub?.subcontractorName ?? 'Al-Amal Water Tankers Fleet',
      periodStart: params.periodStart,
      periodEnd: params.periodEnd,
      invoicePrefix: activeTenant!.branding.invoicePrefixSub,
      waybillBundleRef: params.waybillBundleRef,
    });
    updateActiveTenant((cur) => ({
      ...cur,
      subcontractorInvoices: [created, ...cur.subcontractorInvoices],
    }));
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
  }

  function handleRecordPayment(params: {
    invoiceType: 'client' | 'subcontractor';
    invoiceId: string;
    invoiceNo: string;
    amountUsd: number;
    paymentMethod: PaymentMethodCode;
    paymentMethodOther?: string;
    referenceNo: string;
    receiptName?: string;
    notes?: string;
    autoConfirm: boolean;
  }) {
    setGateAlert(null);
    enforceBillingGate();
    validatePaymentInput({
      amountUsd: params.amountUsd,
      paymentMethod: params.paymentMethod,
      paymentMethodOther: params.paymentMethodOther,
    });

    const isConfirmed = activeRole === 'wac_admin' && params.autoConfirm;
    const newPayment: InvoicePayment = {
      id: `pay-${Date.now()}`,
      invoiceType: params.invoiceType,
      invoiceId: params.invoiceId,
      invoiceNo: params.invoiceNo,
      amountUsd: params.amountUsd,
      paymentMethod: params.paymentMethod,
      paymentMethodOther: params.paymentMethodOther,
      referenceNo: params.referenceNo,
      receiptName: params.receiptName,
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
    } catch (err) {
      setGateAlert(err instanceof Error ? err.message : 'Payment confirmation blocked.');
    }
  }

  function handleSaveBranding(updated: TenantBranding) {
    setGateAlert(null);
    enforceBillingGate();
    applyBrandingObject(updated);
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

  // Exempt from HTTP 402 Billing Gate so suspended tenants can always settle & reactivate
  function handleChangeSubscriptionStatus(status: SubscriptionStatus) {
    setGateAlert(null);
    updateActiveTenant((cur) => ({
      ...cur,
      info: {
        ...cur.info,
        subscriptionStatus: status,
      },
    }));
  }

  function handleSubmitPlatformPayment(data: {
    amountUsd: number;
    paymentMethod: PaymentMethodCode;
    paymentMethodOther?: string;
    referenceNo: string;
    receiptName?: string;
  }) {
    validatePaymentInput({
      amountUsd: data.amountUsd,
      paymentMethod: data.paymentMethod,
      paymentMethodOther: data.paymentMethodOther,
    });
    updateActiveTenant((cur) => ({
      ...cur,
      platformPayments: [
        {
          id: `pp-${Date.now()}`,
          amountUsd: data.amountUsd,
          paymentMethod: data.paymentMethod,
          paymentMethodOther: data.paymentMethodOther,
          paymentRef: data.referenceNo,
          receiptName: data.receiptName,
          status: 'pending',
          createdAt: new Date().toISOString().slice(0, 10),
        },
        ...cur.platformPayments,
      ],
    }));
  }

  const activeNavMeta = visibleNavItems.find((n) => n.id === activeTab) ?? visibleNavItems[0];
  const roleInfo = ROLE_META[activeRole];

  const sidebarContent = (
    <div className="flex flex-col h-full">
      {/* Tenant White-Label Identity */}
      <div className="px-5 py-5 border-b border-slate-800 space-y-2">
        <div className="flex items-center gap-3 min-w-0">
          {!logoError ? (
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
            <div className="text-[11px] font-mono text-slate-400 truncate">
              {activeTenant.info.subdomain}
            </div>
          </div>
        </div>
      </div>

      {/* Role-Filtered Navigation */}
      <nav aria-label="Portal modules" className="flex-1 px-3 py-4 space-y-1 overflow-y-auto">
        {visibleNavItems.map((item) => {
          const Icon = item.icon;
          const isActive = activeTab === item.id;
          const itemLabel =
            item.id === 'dashboard' && activeRole === 'subcontractor'
              ? 'Fleet Dashboard'
              : item.label;

          return (
            <button
              key={item.id}
              type="button"
              aria-current={isActive ? 'page' : undefined}
              onClick={() => {
                setActiveTab(item.id);
                setGateAlert(null);
                setMobileMenuOpen(false);
              }}
              className={`w-full flex items-center gap-3 px-3 py-2.5 text-sm rounded-md text-left whitespace-nowrap ${
                isActive
                  ? 'text-white font-medium'
                  : 'text-slate-300 hover:text-white hover:bg-slate-800/70'
              }`}
              style={isActive ? { backgroundColor: 'var(--brand-primary)' } : undefined}
            >
              <Icon className="w-4 h-4 shrink-0" aria-hidden="true" />
              <span className="truncate">{itemLabel}</span>
            </button>
          );
        })}
      </nav>

      {/* Active Role & Isolation Footer */}
      <div className="p-4 border-t border-slate-800 space-y-3">
        <div className="space-y-1.5">
          <div className="text-[11px] text-slate-400">Active Portal Role</div>
          <div className="grid grid-cols-3 gap-1" role="group" aria-label="Switch portal role">
            {(['wac_admin', 'client_who', 'subcontractor'] as const).map((r) => (
              <button
                key={r}
                type="button"
                aria-pressed={activeRole === r}
                onClick={() => {
                  setActiveRole(r);
                  setGateAlert(null);
                  setMobileMenuOpen(false);
                }}
                className={`px-1.5 py-1.5 text-[11px] font-medium rounded text-center truncate ${
                  activeRole === r
                    ? 'bg-slate-700 text-white'
                    : 'bg-slate-900 text-slate-400 hover:text-slate-200'
                }`}
              >
                {ROLE_META[r].shortLabel}
              </button>
            ))}
          </div>
        </div>

        <div className="flex items-center justify-between gap-2 pt-2 border-t border-slate-800/80 text-xs">
          <span className="font-mono text-[11px] text-slate-500 truncate">
            DB: tenant_{activeTenant.info.slug?.replace('-', '_')}
          </span>
          <button
            type="button"
            onClick={() => {
              setActiveRole(null);
              setGateAlert(null);
              setMobileMenuOpen(false);
            }}
            className="inline-flex items-center gap-1 text-slate-400 hover:text-white whitespace-nowrap shrink-0"
          >
            <LogOut className="w-3.5 h-3.5" aria-hidden="true" />
            Portal Home
          </button>
        </div>
      </div>
    </div>
  );

  return (
    <div className="min-h-screen bg-[#0B1120] text-slate-100 flex">
      {/* Desktop Fixed Sidebar */}
      <aside className="hidden lg:flex lg:flex-col lg:w-72 lg:shrink-0 border-r border-slate-800 bg-[#0F172A] print:hidden">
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
          <div className="relative w-72 max-w-[85vw] bg-[#0F172A] border-r border-slate-800 h-full z-10 flex flex-col">
            <div className="flex justify-end px-4 pt-3">
              <button
                type="button"
                aria-label="Close navigation menu"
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
        <header className="border-b border-slate-800 bg-[#0B1120]/95 sticky top-0 z-20 px-4 sm:px-8 py-3.5 flex items-center justify-between gap-4 print:hidden">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              aria-label="Open navigation menu"
              onClick={() => setMobileMenuOpen(true)}
              className="lg:hidden p-1.5 text-slate-300 hover:text-white border border-slate-800 rounded-md"
            >
              <Menu className="w-5 h-5" />
            </button>
            <div className="min-w-0">
              <div className="text-xs text-slate-400 truncate">
                {roleInfo.label} · {activeTenant.info.subdomain}
              </div>
              <h1 className="text-sm font-semibold text-slate-100 truncate">
                {activeNavMeta?.label ?? 'Dashboard'}
              </h1>
            </div>
          </div>

          <div className="flex items-center gap-3 shrink-0">
            <button
              type="button"
              onClick={() => {
                setActiveRole(null);
                setGateAlert(null);
              }}
              className="hidden sm:inline-flex items-center gap-1.5 px-3 py-1.5 text-xs text-slate-300 hover:text-white border border-slate-800 hover:border-slate-700 rounded-md whitespace-nowrap"
            >
              Switch Subdomain
            </button>
          </div>
        </header>

        <main className="flex-1 w-full max-w-[1440px] mx-auto px-4 sm:px-8 py-6 space-y-6">
          {/* Subscription Billing Gate Banner (past_due or suspended) */}
          <BillingGateBanner
            status={activeTenant.info.subscriptionStatus}
            gracePeriodEndsAt={activeTenant.info.gracePeriodEndsAt}
            role={activeRole}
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

          {/* Active Portal Module */}
          {activeTab === 'dashboard' && (
            <ExecutiveDashboard
              key={`dash-${activeTenant.info.slug}-${activeRole}`}
              workspace={activeTenant}
              role={activeRole}
              onNavigate={(tab) => setActiveTab(tab as PortalTab)}
            />
          )}

          {activeTab === 'matrix' && (
            <DeliveryMatrix365
              key={`matrix-${activeTenant.info.slug}-${activeRole}`}
              workspace={activeTenant}
              facilities={activeTenant.facilities}
              deliveries={activeTenant.deliveries}
              role={activeRole}
              isWriteBlocked={isWriteBlocked}
              onUpsertDelivery={handleUpsertDelivery}
              onImportDeliveries={handleImportDeliveries}
              onVerifyDelivery={handleVerifyDelivery}
            />
          )}

          {activeTab === 'facilities' && (
            <FacilitiesAndRates
              key={`fac-${activeTenant.info.slug}-${activeRole}`}
              role={activeRole}
              workspace={activeTenant}
              onAddFacility={handleAddFacility}
            />
          )}

          {activeTab === 'client-invoices' && activeRole !== 'subcontractor' && (
            <InvoicingModule
              key={`cl-inv-${activeTenant.info.slug}-${activeRole}`}
              mode="client"
              role={activeRole}
              workspace={activeTenant}
              isWriteBlocked={isWriteBlocked}
              onGenerateClientInvoice={handleGenerateClientInvoice}
              onUpdateClientInvoiceStatus={handleUpdateClientInvoiceStatus}
              onSubmitSubInvoice={handleSubmitSubInvoice}
              onReviewSubInvoice={handleReviewSubInvoice}
              onRecordPayment={handleRecordPayment}
              onDecidePayment={handleDecidePayment}
            />
          )}

          {activeTab === 'sub-invoices' && activeRole !== 'client_who' && (
            <InvoicingModule
              key={`sub-inv-${activeTenant.info.slug}-${activeRole}`}
              mode="subcontractor"
              role={activeRole}
              workspace={activeTenant}
              isWriteBlocked={isWriteBlocked}
              onGenerateClientInvoice={handleGenerateClientInvoice}
              onUpdateClientInvoiceStatus={handleUpdateClientInvoiceStatus}
              onSubmitSubInvoice={handleSubmitSubInvoice}
              onReviewSubInvoice={handleReviewSubInvoice}
              onRecordPayment={handleRecordPayment}
              onDecidePayment={handleDecidePayment}
            />
          )}

          {activeTab === 'branding' && activeRole === 'wac_admin' && (
            <AdminBrandingSettings
              key={`brand-${activeTenant.info.slug}`}
              branding={activeTenant.branding}
              subdomain={activeTenant.info.subdomain ?? 'wac-ye.water-erp.online'}
              onSaveBranding={handleSaveBranding}
            />
          )}

          {activeTab === 'billing' && activeRole === 'wac_admin' && (
            <AdminBillingPage
              key={`bill-${activeTenant.info.slug}`}
              workspace={activeTenant}
              onChangeSubscriptionStatus={handleChangeSubscriptionStatus}
              onSubmitPlatformPayment={handleSubmitPlatformPayment}
            />
          )}
        </main>
      </div>
    </div>
  );
}
