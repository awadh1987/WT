export type PortalRole = 'wac_admin' | 'client_who' | 'subcontractor';

export type GenericPortalRole = 'tenant_admin' | 'client' | 'subcontractor';

export type WtsPortalRole =
  | 'vendor_admin'
  | 'water_source_portal'
  | 'subcontractor_portal'
  | 'client_portal'
  | 'beneficiary_portal';

export type AnyPortalRole = WtsPortalRole | PortalRole | GenericPortalRole;

export type RateType = 'per_m3' | 'per_trip';

export type EntityStatus = 'active' | 'inactive' | 'suspended' | 'archived';

export type ContractStatus = 'draft' | 'active' | 'expired' | 'closed';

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

export type CurrencyCode = 'USD' | 'YER' | 'SAR';
export type FxRegime = 'STANDARD' | 'SANAA' | 'ADEN';

export type PaymentMethodCode =
  | 'USD_BANK_WIRE'
  | 'BANK_TRANSFER'
  | 'AL_KURAIMI_MKURAIMI'
  | 'JAWALI'
  | 'FLOOSAK'
  | 'ONECASH'
  | 'CASH_OFFICE'
  | 'EXCHANGE_HOUSE'
  | 'bank_transfer'
  | 'kuraimi'
  | 'wire_usd'
  | 'cheque'
  | 'cash'
  | 'other';

export interface PaymentMethodOption {
  code: PaymentMethodCode;
  label: string;
  labelAr?: string;
  category?: 'bank' | 'wallet' | 'exchange' | 'cash' | 'other';
  requiresWalletFields?: boolean;
  requiresExchangeOffice?: boolean;
  walletProviderDefault?: string;
}

export interface FxRateEntry {
  id?: string;
  base_currency: string;
  quote_currency: CurrencyCode | string;
  fx_regime: FxRegime;
  rate_to_usd: number;
  effective_at: string;
  source: string;
  notes?: string | null;
  created_by?: string;
  is_active?: boolean;
  is_tenant_override?: boolean;
}

export type OperationalItemType =
  | 'lta_item'
  | 'facility'
  | 'water_source'
  | 'tank_capacity'
  | 'dispatch_line_item'
  | 'invoice_item';

export type OperationalItemStatus = 'draft' | 'active' | 'settled' | 'invoiced' | 'archived';

export interface OperationalItem {
  id: string;
  item_type: OperationalItemType;
  code: string;
  name: string;
  name_ar?: string | null;
  description?: string | null;
  unit: string;
  qty: number;
  unit_price: number;
  line_total_original: number;
  currency: CurrencyCode | string;
  fx_regime: FxRegime;
  fx_rate_to_usd: number;
  amount_usd_equivalent: number;
  status: OperationalItemStatus;
  accounting_period?: string | null;
  source_table?: string | null;
  source_record_id?: string | null;
  metadata?: Record<string, unknown>;
  version: number;
  deleted_at?: string | null;
  deleted_by?: string | null;
  delete_reason?: string | null;
  created_by?: string | null;
  updated_by?: string | null;
  created_at: string;
  updated_at: string;
}

export interface AmendmentRecord {
  id: string;
  entity_type: string;
  entity_id: string;
  version_before: number;
  version_after: number;
  reason: string;
  before: Record<string, unknown>;
  after: Record<string, unknown>;
  diff: Record<string, { before: unknown; after: unknown }>;
  currency: string;
  fx_regime: FxRegime;
  fx_rate_to_usd: number;
  delta_usd_equivalent: number;
  requires_dual_approval: boolean;
  approval_status: 'pending_second_approval' | 'applied' | 'rejected';
  supervisor_override_reason?: string | null;
  approved_by?: string | null;
  approved_at?: string | null;
  actor_id?: string | null;
  actor_email: string;
  actor_role: string;
  request_id?: string | null;
  created_at: string;
}

export interface AccountingPeriodLock {
  period_yyyy_mm: string;
  status: 'open' | 'closed';
  closed_by?: string | null;
  closed_at?: string | null;
  close_reason?: string | null;
  reopened_by?: string | null;
  reopened_at?: string | null;
  reopen_reason?: string | null;
}

export interface TenantErpSettings {
  default_language?: 'en' | 'ar';
  default_currency: CurrencyCode | string;
  default_fx_regime: FxRegime;
  weekend_days?: 'Fri-Sat' | 'Sat-Sun' | 'Fri';
  default_tanker_capacity_l?: number;
  auto_lock_accounting_months?: boolean;
  auto_approve_self_registration?: boolean;
  focal_point_email?: string;
  focal_point_phone?: string;
  whatsapp_alerts_enabled?: boolean;
  payment_wallets?: Record<string, string>;
  fx_overrides: Record<string, number>;
  reconciliation_tolerance_pct: number;
  reconciliation_tolerance_m3: number;
  dual_approval_threshold_usd: number;
  annual_budget_cap_usd?: number | null;
  updated_at?: string;
}

export interface WaybillReconciliationRow {
  facility_id: number;
  facility_code?: string | null;
  facility_name: string;
  dispatched_m3: number;
  delivered_signed_m3: number;
  billed_client_m3: number;
  billed_subcontractor_m3: number;
  variance_dispatch_vs_delivered_m3: number;
  variance_delivered_vs_billed_m3: number;
  variance_dispatch_vs_delivered_pct: number;
  variance_delivered_vs_billed_pct: number;
  status: 'reconciled' | 'mismatch';
}

export interface Client {
  clientId: string;
  tenantId: string;
  clientCode: string;
  clientName: string;
  currency: string;
  defaultFrcMinPpm: number;
  defaultFrcMaxPpm: number;
  governorate?: string;
  hubFo?: string;
  contactPhone?: string;
  contactEmail?: string;
  onboardingStatus?: 'self_registered' | 'approved' | 'suspended' | 'rejected';
  status: Extract<EntityStatus, 'active' | 'inactive' | 'archived' | 'suspended'>;
}

export interface Contract {
  contractId: string;
  tenantId: string;
  clientId: string;
  contractRef: string;
  contractName: string;
  currency: string;
  annualBudgetCapUsd: number;
  startDate: string;
  validUntil: string;
  isLocked: boolean;
  status: ContractStatus;
}

export interface BankDetails {
  bankName: string;
  accountName: string;
  accountNumber: string;
  ibanOrSwift: string;
  currency: string;
}

export interface Subcontractor {
  subcontractorId: string;
  tenantId: string;
  userId?: string;
  vendorCode: string;
  vendorName: string;
  contactPerson: string;
  phone: string;
  governorate?: string;
  truckCount?: number;
  bankDetails: BankDetails;
  taxId: string;
  onboardingStatus?: 'self_registered' | 'approved' | 'suspended' | 'rejected';
  status: Extract<EntityStatus, 'active' | 'inactive' | 'suspended'>;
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
  bankDetails: BankDetails;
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

export interface LtaRateRow {
  id: number;
  clientId?: string;
  contractId?: string;
  rateCode?: string;
  hubFo: string;
  governorate?: string;
  district?: string;
  destination: string;
  distanceBandKm?: string;
  truckCapacityM3?: number;
  lookupKey: string;
  clientUnitRateUsd?: number;
  waterCostM3: number;
  asphaltKmRate: number;
  nonAsphaltKmRate: number;
  pumpyKmRate: number;
  ltaRef: string;
  effectiveDate?: string;
  validUntil: string;
  isLocked: boolean;
}

export interface HealthFacility {
  id: number;
  clientId?: string;
  contractId?: string;
  facilityCode?: string;
  name: string;
  hubFo: string;
  hubFoOther?: string;
  governorate?: string;
  district?: string;
  destination: string;
  category?: string;
  assignedRateCode?: string;
  ltaRateId: number;
  dailyTargetM3?: number;
  monthlyCapM3?: number;
  monthlyLiters: number;
  durationMonths: number;
  kmAsphalt: number;
  kmNonAsphalt: number;
  kmPumpy: number;
  roadTypeOther?: string;
  unitRateUsdM3?: number;
  isActive: boolean;
  deletedAt?: string | null;
}

export interface SubcontractorRate {
  id: number;
  subcontractorId: string;
  subcontractorName: string;
  vendorCode?: string;
  vendorName?: string;
  clientId?: string;
  contractId?: string;
  governorate?: string;
  facilityId: number;
  truckPlate?: string;
  truckCapacityM3?: number;
  costRateUsd?: number;
  rateType?: RateType;
  waterCostM3: number;
  asphaltKmRate: number;
  nonAsphaltKmRate: number;
  pumpyKmRate: number;
}

export interface DailyDelivery {
  id: number;
  clientId?: string;
  contractId?: string;
  facilityId: number;
  subcontractorId?: string;
  vendorCode?: string;
  vendorName?: string;
  deliveryDate: string; // YYYY-MM-DD
  plannedM3?: number;
  deliveredM3?: number;
  qtyLiters: number;
  tripCount?: number;
  waybillNo: string;
  deliveryNoteRef?: string;
  truckPlate: string;
  driverName: string;
  frcChlorinePpm?: number | null;
  frcMgL: number | null;
  tankerClean: boolean;
  podSigned?: boolean;
  status: DeliveryStatus;
  remarks?: string;
  version?: number;
  deletedAt?: string | null;
  deletedBy?: string | null;
  deleteReason?: string | null;
}

export interface InvoiceLine {
  clientId?: string;
  contractId?: string;
  subcontractorId?: string;
  facilityId: number;
  facilityName: string;
  rateCode?: string;
  truckPlate?: string;
  description: string;
  qtyM3: number;
  tripCount?: number;
  rateType?: RateType;
  clientUnitRateUsd?: number;
  costRateUsd?: number;
  unitRateM3: number;
  podSigned?: boolean;
  lineTotalUsd: number;
}

export interface ClientInvoice {
  id: string;
  invoiceNo: string;
  clientId?: string;
  contractId?: string;
  clientName: string;
  currency?: string;
  periodStart: string;
  periodEnd: string;
  totalLiters: number;
  totalM3: number;
  subtotalUsd: number;
  vatOrFeeUsd?: number;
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
  certNo?: string;
  subcontractorId: string;
  subcontractorName: string;
  vendorCode?: string;
  vendorName?: string;
  clientId?: string;
  contractId?: string;
  billingPeriod?: string;
  periodStart: string;
  periodEnd: string;
  totalLiters: number;
  totalM3: number;
  grossAmountUsd?: number;
  retentionUsd?: number;
  penaltiesUsd?: number;
  advancesUsd?: number;
  netPayableUsd?: number;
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
  currency?: CurrencyCode | string;
  amountOriginal?: number;
  fxRegime?: FxRegime;
  fxRateToUsd?: number;
  amountUsdEquivalent?: number;
  paymentMethod: PaymentMethodCode;
  paymentMethodOther?: string;
  walletProvider?: string;
  senderName?: string;
  senderPhoneOrWalletId?: string;
  transferRef?: string;
  exchangeOffice?: string;
  referenceNo: string;
  receiptName?: string;
  receiptAttachmentRef?: string;
  receiptRef?: string;
  paidAt: string;
  status: 'pending' | 'confirmed' | 'rejected';
  notes?: string;
}

export interface PlatformPaymentRecord {
  id: string;
  amountUsd: number;
  currency?: CurrencyCode | string;
  amountOriginal?: number;
  fxRegime?: FxRegime;
  fxRateToUsd?: number;
  amountUsdEquivalent?: number;
  paymentMethod: PaymentMethodCode;
  paymentMethodOther?: string;
  walletProvider?: string;
  senderName?: string;
  senderPhoneOrWalletId?: string;
  transferRef?: string;
  exchangeOffice?: string;
  paymentRef: string;
  receiptName?: string;
  receiptAttachmentRef?: string;
  receiptRef?: string;
  status: 'pending' | 'verified' | 'rejected';
  createdAt: string;
}

export type WaterSourceApprovalStatus =
  | 'pending_test'
  | 'pending_client_approval'
  | 'approved'
  | 'suspended'
  | 'rejected';

export type WaterQualityTestType = 'baseline' | 'periodic' | 'incident_retest';

export type ClientApprovalStatus = 'pending' | 'approved' | 'rejected';

export type TankerF01Status = 'pass' | 'fail' | 'expired';

export type MonthlyPlanStatus = 'draft' | 'approved' | 'in_progress' | 'completed' | 'cancelled';

export type DispatchTripStatus =
  | 'scheduled'
  | 'loading'
  | 'in_transit'
  | 'delivered_pending_sub_proof'
  | 'delivered_pending_beneficiary'
  | 'confirmed'
  | 'rejected';

export type BeneficiaryReceiptStatus = 'pending' | 'confirmed' | 'rejected';

export type CapaIncidentType =
  | 'water_quality'
  | 'seal_broken'
  | 'delay'
  | 'breakdown'
  | 'security'
  | 'short_volume';

export type CapaSeverity = 'high' | 'medium' | 'low';

export type CapaStatus = 'open' | 'in_progress' | 'closed';

export type BankAccountOwnerType = 'vendor' | 'subcontractor';

export type ClientInvoiceGreenLightStatus = 'locked' | 'green_lit' | 'invoiced' | 'paid';

export type SubcontractorPayoutStatus = 'pending_proof' | 'verified' | 'paid';

export type AuditOutcome = 'allowed' | 'denied';

export type TenantUserStatus = 'active' | 'suspended' | 'deactivated';

export interface TenantUser {
  id: string;
  email: string;
  fullName: string;
  role: AnyPortalRole;
  canonicalRole?: WtsPortalRole | null;
  orgName: string;
  phone?: string;
  isPartyAdmin?: boolean;
  onboardingStatus?: 'self_registered' | 'approved' | 'suspended' | 'rejected';
  vendorId?: string;
  clientId?: string;
  subcontractorId?: string;
  sourceId?: string;
  beneficiaryId?: number;
  createdByUserId?: string;
  isActive: boolean;
  status?: TenantUserStatus;
  mustChangePassword?: boolean;
  requireMfa?: boolean;
  mfaEnabled?: boolean;
  mfaEnrolledAt?: string;
  sessionVersion?: number;
  passwordSetAt?: string;
  lastLoginAt?: string;
  invitedByLinkId?: string;
  scopeLabel?: string;
  createdAt: string;
}

export interface WaterSource {
  id: string;
  tenantId: string;
  vendorId: string;
  name: string;
  code: string;
  governorate: string;
  district?: string;
  gpsLat?: number;
  gpsLng?: number;
  ownerName?: string;
  ownerPhone?: string;
  authorityApprovalNo?: string;
  dailyCapacityM3: number;
  costPerM3Usd: number;
  approvalStatus: WaterSourceApprovalStatus;
  isBackup: boolean;
  createdAt: string;
}

export interface WaterQualityTest {
  id: string;
  sourceId: string;
  clientId: string;
  contractId?: string;
  testType: WaterQualityTestType;
  ph?: number;
  turbidityNtu?: number;
  frcMgL?: number;
  tds?: number;
  fecalColiformCfu?: number;
  labName: string;
  certificateRef: string;
  submittedByVendorId?: string;
  clientApprovalStatus: ClientApprovalStatus;
  clientApprovedBy?: string;
  clientApprovedAt?: string;
  expiresAt?: string;
  createdAt?: string;
}

export interface FleetTanker {
  id: string;
  subcontractorId: string;
  plateNo: string;
  internalCode?: string;
  capacityM3: number;
  tankMaterial?: string;
  isBackupFleet: boolean;
  lastSterilizationDate?: string;
  nextSterilizationDue?: string;
  quarterlyF01Status: TankerF01Status;
  quarterlyF01Due?: string;
  active: boolean;
  createdAt?: string;
}

export interface MonthlyPlan {
  id: string;
  clientId: string;
  contractId: string;
  beneficiaryId: number;
  monthYyyyMm: string;
  targetLiters: number;
  approvedSourceId?: string;
  assignedSubcontractorId?: string;
  status: MonthlyPlanStatus;
  createdAt?: string;
}

export interface DispatchTrip {
  id: string;
  waybillNo: string;
  clientWaybillRef?: string;
  subJobRef?: string;
  planId?: string;
  sourceId: string;
  subcontractorId: string;
  tankerId: string;
  beneficiaryId: number;
  clientId: string;
  contractId?: string;
  driverName: string;
  driverPhone?: string;
  // F-04 Readiness
  f04Ok: boolean;
  f04CheckedAt?: string;
  // F-05 Filling & Chlorination
  volumeLoadedL?: number;
  chlorineMethod?: string;
  chlorineDosageG?: number;
  contactTimeMinutes?: number;
  sourceFrcMgL?: number;
  sourceTurbidityNtu?: number;
  topHatchSealId?: string;
  dischargeValveSealId?: string;
  departedAt?: string;
  // F-06 Delivery & Beneficiary Verification
  arrivedAt?: string;
  sealsIntact?: boolean;
  deliveryFrcMgL?: number;
  deliveryTurbidityNtu?: number;
  tasteOk?: boolean;
  visualOk?: boolean;
  smellOk?: boolean;
  volumeReceivedL?: number;
  beneficiaryStatus: BeneficiaryReceiptStatus;
  beneficiaryConfirmedAt?: string;
  beneficiaryNotes?: string;
  status: DispatchTripStatus;
  clientInvoiceGreenLight?: ClientInvoiceGreenLightStatus;
  subcontractorPayoutStatus?: SubcontractorPayoutStatus;
  etaAt?: string;
  createdAt?: string;
}

export interface CapaIncident {
  id: string;
  tripId?: string;
  sourceId?: string;
  tankerId?: string;
  incidentType: CapaIncidentType;
  severity: CapaSeverity;
  slaHours: number;
  rootCause?: string;
  correctiveAction?: string;
  status: CapaStatus;
  dueAt?: string;
  closedAt?: string;
  createdAt?: string;
}

export interface BankAccount {
  id: string;
  tenantId: string;
  ownerType: BankAccountOwnerType;
  ownerId: string;
  bankName: string;
  accountName: string;
  accountNumber: string;
  ibanOrSwift?: string;
  currency: string;
  isPrimary: boolean;
  isActive: boolean;
  createdAt?: string;
}

export interface SettlementLedgerEntry {
  id: string;
  tenantId: string;
  tripId?: string;
  clientInvoiceId?: string;
  subcontractorInvoiceId?: string;
  clientId: string;
  subcontractorId: string;
  vendorBankAccountId?: string;
  subcontractorBankAccountId?: string;
  clientAmountUsd: number;
  subcontractorAmountUsd: number;
  grossMarginUsd: number;
  clientInvoiceGreenLight: ClientInvoiceGreenLightStatus;
  subcontractorPayoutStatus: SubcontractorPayoutStatus;
  referenceNo?: string;
  notes?: string;
  updatedAt?: string;
  createdAt?: string;
}

export interface AccessAuditLog {
  id: string;
  tenantId: string;
  actorUserId?: string;
  actorRole: AnyPortalRole | 'super_admin';
  action: string;
  resourceType: string;
  resourceId?: string;
  targetRole?: string;
  outcome: AuditOutcome;
  reason?: string;
  ipAddress?: string;
  metadata?: Record<string, unknown>;
  createdAt: string;
}

export type InvitePortalRole =
  | 'client_portal'
  | 'subcontractor_portal'
  | 'water_source_portal'
  | 'beneficiary_portal';

export type PortalInviteStatus = 'active' | 'redeemed' | 'revoked' | 'expired';

export interface PortalInviteLink {
  id: string;
  tenantId: string;
  portalRole: InvitePortalRole;
  tokenHash: string;
  /** Held strictly in memory for issuance copy/preview; omitted in persisted/redacted views. */
  rawToken?: string;
  label: string;
  targetHost: string;
  inviteUrl: string;
  queryInviteUrl?: string;
  invitePath: string;
  previewPath: string;
  partyLabel?: string;
  inviteEmail?: string;
  emailDomain?: string;
  requireMfa?: boolean;
  resendCount?: number;
  lastSentAt?: string;
  partyScope?: {
    clientId?: string;
    subcontractorId?: string;
    sourceId?: string;
    beneficiaryId?: number;
  };
  clientId?: string;
  subcontractorId?: string;
  sourceId?: string;
  beneficiaryId?: number;
  singleUse: boolean;
  maxUses: number;
  useCount: number;
  status: PortalInviteStatus;
  expiresAt: string;
  redeemedAt?: string;
  revokedAt?: string;
  createdByRole: WtsPortalRole;
  createdAt: string;
}

export interface TenantWorkspaceData {
  info: PublicTenantInfo;
  branding: TenantBranding;
  clients: Client[];
  contracts: Contract[];
  subcontractors: Subcontractor[];
  facilities: HealthFacility[];
  subcontractorRates: SubcontractorRate[];
  deliveries: DailyDelivery[];
  clientInvoices: ClientInvoice[];
  subcontractorInvoices: SubcontractorInvoice[];
  payments: InvoicePayment[];
  platformPayments: PlatformPaymentRecord[];
  users?: TenantUser[];
  waterSources?: WaterSource[];
  waterQualityTests?: WaterQualityTest[];
  fleetTankers?: FleetTanker[];
  monthlyPlans?: MonthlyPlan[];
  dispatchTrips?: DispatchTrip[];
  capaIncidents?: CapaIncident[];
  bankAccounts?: BankAccount[];
  settlementLedger?: SettlementLedgerEntry[];
  accessAuditLogs?: AccessAuditLog[];
  portalInvites?: PortalInviteLink[];
}
