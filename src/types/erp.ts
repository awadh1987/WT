export type PortalRole = 'wac_admin' | 'client_who' | 'subcontractor';

export type SubscriptionStatus = 'trial' | 'active' | 'past_due' | 'suspended';

export type DeliveryStatus = 'Pending' | 'Verified' | 'Rejected';

export type ClientInvoiceStatus = 'draft' | 'issued' | 'partially_paid' | 'paid' | 'overdue' | 'void';

export type SubcontractorInvoiceStatus =
  | 'draft'
  | 'submitted'
  | 'approved'
  | 'partially_paid'
  | 'paid'
  | 'rejected';

export type PaymentMethodCode =
  | 'bank_transfer'
  | 'kuraimi'
  | 'wire_usd'
  | 'cheque'
  | 'cash'
  | 'other';

export interface PaymentMethodOption {
  code: PaymentMethodCode;
  label: string;
}

export interface TenantBranding {
  displayName: string;
  logoUrl: string;
  faviconUrl: string;
  primaryColor: string;
  secondaryColor: string;
  accentColor: string;
  darkModeDefault: boolean;
  invoicePrefixClient: string;
  invoicePrefixSub: string;
  taxId: string;
  bankDetails: {
    bankName: string;
    accountName: string;
    accountNumber: string;
    ibanOrSwift: string;
    currency: string;
  };
  footerText: string;
  supportEmail: string;
  supportPhone: string;
}

export interface PublicTenantInfo {
  isPlatformRoot: boolean;
  tenantId?: string;
  slug?: string;
  subdomain?: string;
  orgName: string;
  logoUrl: string;
  faviconUrl: string;
  colors: {
    primary: string;
    secondary: string;
    accent: string;
  };
  subscriptionStatus: SubscriptionStatus;
  gracePeriodEndsAt?: string;
  planCode: 'starter' | 'pro' | 'enterprise';
}

export interface HealthFacility {
  id: number;
  name: string;
  hubFo: string;
  hubFoOther?: string;
  destination: string;
  ltaRateId: number;
  monthlyLiters: number;
  durationMonths: number;
  kmAsphalt: number;
  kmNonAsphalt: number;
  kmPumpy: number;
  roadTypeOther?: string;
  isActive: boolean;
}

export interface SubcontractorRate {
  id: number;
  subcontractorId: string;
  subcontractorName: string;
  facilityId: number;
  waterCostM3: number;
  asphaltKmRate: number;
  nonAsphaltKmRate: number;
  pumpyKmRate: number;
}

export interface DailyDelivery {
  id: number;
  facilityId: number;
  deliveryDate: string; // YYYY-MM-DD
  qtyLiters: number;
  waybillNo: string;
  truckPlate: string;
  driverName: string;
  frcMgL: number | null;
  tankerClean: boolean;
  status: DeliveryStatus;
  remarks?: string;
}

export interface InvoiceLine {
  facilityId: number;
  facilityName: string;
  description: string;
  qtyM3: number;
  unitRateM3: number;
  lineTotalUsd: number;
}

export interface ClientInvoice {
  id: string;
  invoiceNo: string;
  clientName: string;
  periodStart: string;
  periodEnd: string;
  totalLiters: number;
  totalM3: number;
  subtotalUsd: number;
  taxUsd: number;
  totalUsd: number;
  paidUsd: number;
  dueDate: string;
  status: ClientInvoiceStatus;
  notes?: string;
  lines: InvoiceLine[];
}

export interface SubcontractorInvoice {
  id: string;
  invoiceNo: string;
  subcontractorId: string;
  subcontractorName: string;
  periodStart: string;
  periodEnd: string;
  totalLiters: number;
  totalM3: number;
  totalUsd: number;
  paidUsd: number;
  dueDate: string;
  status: SubcontractorInvoiceStatus;
  waybillBundleRef?: string;
  notes?: string;
  lines: InvoiceLine[];
}

export interface InvoicePayment {
  id: string;
  invoiceType: 'client' | 'subcontractor';
  invoiceId: string;
  invoiceNo: string;
  amountUsd: number;
  paymentMethod: PaymentMethodCode;
  paymentMethodOther?: string;
  referenceNo: string;
  receiptName?: string;
  paidAt: string;
  status: 'pending' | 'confirmed' | 'rejected';
  notes?: string;
}

export interface PlatformPaymentRecord {
  id: string;
  amountUsd: number;
  paymentMethod: PaymentMethodCode;
  paymentMethodOther?: string;
  paymentRef: string;
  receiptName?: string;
  status: 'pending' | 'verified' | 'rejected';
  createdAt: string;
}

export interface TenantWorkspaceData {
  info: PublicTenantInfo;
  branding: TenantBranding;
  facilities: HealthFacility[];
  subcontractorRates: SubcontractorRate[];
  deliveries: DailyDelivery[];
  clientInvoices: ClientInvoice[];
  subcontractorInvoices: SubcontractorInvoice[];
  payments: InvoicePayment[];
  platformPayments: PlatformPaymentRecord[];
}
