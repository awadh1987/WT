import {
  AccessAuditLog,
  AnyPortalRole,
  AuditOutcome,
  BankAccount,
  CapaIncident,
  CapaIncidentType,
  DispatchTrip,
  FleetTanker,
  HealthFacility,
  SettlementLedgerEntry,
  TenantUser,
  WaterQualityTest,
  WaterSource,
  WtsPortalRole,
} from '../types/erp';

// ---------------------------------------------------------------------------
// Compliance Constants (SOP-01 & Water Quality Thresholds)
// ---------------------------------------------------------------------------

export const PH_MIN = 6.5;
export const PH_MAX = 8.5;
export const TURBIDITY_MAX_NTU = 5.0; // strictly < 5.0 NTU
export const FRC_MIN_MG_L = 0.2;
export const FRC_MAX_MG_L = 0.5;
export const FECAL_COLIFORM_MAX_CFU = 0.0;
export const MIN_CONTACT_TIME_MINUTES = 30;
export const DEFAULT_CAPA_SLA_HOURS = 48;
export const SHORT_VOLUME_TOLERANCE_RATIO = 0.95;

export type ChlorineProductKey =
  | '65pct_calcium_hypochlorite'
  | '70pct_calcium_hypochlorite'
  | '55pct_nadcc_powder'
  | '33g_tablet'
  | '1_67g_tablet'
  | '1pct_owm_solution';

export interface ChlorineProductSpec {
  key: ChlorineProductKey;
  label: string;
  unit: 'g' | 'tablets' | 'mL';
  mode: 'powder' | 'tablet' | 'solution';
  activeFraction?: number;
  activeGramsPerUnit?: number;
  activeGramsPerLiter?: number;
}

export const CHLORINE_PRODUCTS: Record<ChlorineProductKey, ChlorineProductSpec> = {
  '65pct_calcium_hypochlorite': {
    key: '65pct_calcium_hypochlorite',
    label: '65% Calcium Hypochlorite (Powder)',
    unit: 'g',
    mode: 'powder',
    activeFraction: 0.65,
  },
  '70pct_calcium_hypochlorite': {
    key: '70pct_calcium_hypochlorite',
    label: '70% Calcium Hypochlorite (HTH Powder)',
    unit: 'g',
    mode: 'powder',
    activeFraction: 0.7,
  },
  '55pct_nadcc_powder': {
    key: '55pct_nadcc_powder',
    label: '55% Sodium Dichloroisocyanurate (NaDCC Powder)',
    unit: 'g',
    mode: 'powder',
    activeFraction: 0.55,
  },
  '33g_tablet': {
    key: '33g_tablet',
    label: '33g NaDCC Effervescent Tablet (~18.5g active Cl2)',
    unit: 'tablets',
    mode: 'tablet',
    activeGramsPerUnit: 18.5,
  },
  '1_67g_tablet': {
    key: '1_67g_tablet',
    label: '1.67g Chlorine Tablet (~1.0g active Cl2)',
    unit: 'tablets',
    mode: 'tablet',
    activeGramsPerUnit: 1.0,
  },
  '1pct_owm_solution': {
    key: '1pct_owm_solution',
    label: '1% Chlorine Mother Solution (10g/L active Cl2)',
    unit: 'mL',
    mode: 'solution',
    activeGramsPerLiter: 10.0,
  },
};

export const WTS_PORTAL_ROLES: WtsPortalRole[] = [
  'vendor_admin',
  'water_source_portal',
  'subcontractor_portal',
  'client_portal',
  'beneficiary_portal',
];

export const WTS_ROLE_LABELS: Record<
  WtsPortalRole,
  { label: string; shortLabel: string; description: string }
> = {
  vendor_admin: {
    label: 'Vendor Control Plane',
    shortLabel: 'Vendor Admin',
    description: 'Core orchestration, LTA pipeline, QC gates, CAPA isolation, AR/AP & RBAC',
  },
  water_source_portal: {
    label: 'Water Sources Portal',
    shortLabel: 'Water Source',
    description: 'Well registry, authority permits, extraction logs & lab certificates',
  },
  subcontractor_portal: {
    label: 'Subcontractor Portal',
    shortLabel: 'Subcontractor',
    description: 'Fleet tankers, F-01 readiness, SOP-01 dosing, F-04/F-05/F-06 & payouts',
  },
  client_portal: {
    label: 'Client Portal',
    shortLabel: 'Client',
    description: 'Contracts, lab approvals, monthly plans, beneficiary logins & green light',
  },
  beneficiary_portal: {
    label: 'Beneficiary Portal',
    shortLabel: 'Beneficiary',
    description: 'Incoming tanker checks, seal/FRC receipt confirmation & complaints',
  },
};

export function normalizeWtsRole(role: string | null | undefined): WtsPortalRole | null {
  const value = (role ?? '').trim().toLowerCase();
  if (
    value === 'vendor_admin' ||
    value === 'wac_admin' ||
    value === 'tenant_admin' ||
    value === 'admin'
  ) {
    return 'vendor_admin';
  }
  if (value === 'water_source_portal' || value === 'water_source' || value === 'source') {
    return 'water_source_portal';
  }
  if (value === 'subcontractor_portal' || value === 'subcontractor') {
    return 'subcontractor_portal';
  }
  if (value === 'client_portal' || value === 'client_who' || value === 'client') {
    return 'client_portal';
  }
  if (value === 'beneficiary_portal' || value === 'beneficiary') {
    return 'beneficiary_portal';
  }
  return null;
}

export function round2(val: number): number {
  return Math.round((Number(val || 0) + Number.EPSILON) * 100) / 100;
}

// ---------------------------------------------------------------------------
// 1. SOP-01 Chlorination Dosage Calculator
// ---------------------------------------------------------------------------

export interface ChlorinationCalcRow {
  volumeM3: number;
  volumeLiters: number;
  activeChlorineG: number;
  requiredAmount: number;
  unit: 'g' | 'tablets' | 'mL';
}

export interface ChlorinationResult {
  product: ChlorineProductKey;
  label: string;
  targetDoseMgL: number;
  targetPostContactFrcRangeMgL: { min: number; max: number };
  minimumContactTimeMinutes: number;
  calculation: ChlorinationCalcRow;
  referenceTable: ChlorinationCalcRow[];
}

export function calculateChlorinationDosage(
  volumeM3: number,
  product: ChlorineProductKey = '65pct_calcium_hypochlorite',
  targetDoseMgL = 1.0,
): ChlorinationResult {
  if (!Number.isFinite(volumeM3) || volumeM3 <= 0) {
    throw new Error('Volume (m³) must be greater than 0.');
  }
  if (!Number.isFinite(targetDoseMgL) || targetDoseMgL < 0.2 || targetDoseMgL > 10.0) {
    throw new Error('Target dose must be between 0.2 and 10.0 mg/L.');
  }
  const spec = CHLORINE_PRODUCTS[product];
  if (!spec) {
    throw new Error(`Unsupported chlorine product: ${product}`);
  }

  const computeFor = (m3: number): ChlorinationCalcRow => {
    const liters = m3 * 1000;
    const activeCl2G = (liters * targetDoseMgL) / 1000;
    let requiredAmount = 0;
    if (spec.mode === 'powder' && spec.activeFraction) {
      requiredAmount = round2(activeCl2G / spec.activeFraction);
    } else if (spec.mode === 'tablet' && spec.activeGramsPerUnit) {
      requiredAmount = round2(activeCl2G / spec.activeGramsPerUnit);
    } else if (spec.mode === 'solution' && spec.activeGramsPerLiter) {
      requiredAmount = round2((activeCl2G / spec.activeGramsPerLiter) * 1000);
    }
    return {
      volumeM3: round2(m3),
      volumeLiters: Math.round(liters),
      activeChlorineG: round2(activeCl2G),
      requiredAmount,
      unit: spec.unit,
    };
  };

  return {
    product,
    label: spec.label,
    targetDoseMgL,
    targetPostContactFrcRangeMgL: { min: FRC_MIN_MG_L, max: FRC_MAX_MG_L },
    minimumContactTimeMinutes: MIN_CONTACT_TIME_MINUTES,
    calculation: computeFor(volumeM3),
    referenceTable: [10, 15, 20].map(computeFor),
  };
}

// ---------------------------------------------------------------------------
// 2. Zero-Knowledge Party Projection (DTO Firewalls)
// ---------------------------------------------------------------------------

export interface ClientTripDTO {
  id: string;
  clientWaybillRef?: string;
  planId?: string;
  beneficiaryId: number;
  beneficiaryName: string;
  clientId: string;
  contractId?: string;
  carrierLabel: 'Vendor Fleet';
  volumeLoadedL?: number;
  volumeReceivedL?: number;
  sealsIntact?: boolean;
  deliveryFrcMgL?: number;
  deliveryTurbidityNtu?: number;
  tasteOk?: boolean;
  visualOk?: boolean;
  smellOk?: boolean;
  beneficiaryStatus: DispatchTrip['beneficiaryStatus'];
  beneficiaryConfirmedAt?: string;
  beneficiaryNotes?: string;
  status: DispatchTrip['status'];
  clientInvoiceGreenLight?: DispatchTrip['clientInvoiceGreenLight'];
  etaAt?: string;
  departedAt?: string;
  arrivedAt?: string;
  createdAt?: string;
}

export interface SubcontractorTripDTO {
  id: string;
  subJobRef?: string;
  sourceId: string;
  sourceCode: string;
  sourceName: string;
  pickupGovernorate: string;
  dropPointCode: string;
  dropGovernorate: string;
  dropDistrict: string;
  subcontractorId: string;
  tankerId: string;
  plateNo: string;
  driverName: string;
  driverPhone?: string;
  f04Ok: boolean;
  f04CheckedAt?: string;
  volumeLoadedL?: number;
  chlorineMethod?: string;
  chlorineDosageG?: number;
  contactTimeMinutes?: number;
  sourceFrcMgL?: number;
  sourceTurbidityNtu?: number;
  topHatchSealId?: string;
  dischargeValveSealId?: string;
  departedAt?: string;
  arrivedAt?: string;
  sealsIntact?: boolean;
  volumeReceivedL?: number;
  status: DispatchTrip['status'];
  subcontractorPayoutStatus?: DispatchTrip['subcontractorPayoutStatus'];
  etaAt?: string;
  createdAt?: string;
}

export interface SourceTripDTO {
  id: string;
  subJobRef?: string;
  sourceId: string;
  sourceCode: string;
  volumeLoadedL?: number;
  chlorineMethod?: string;
  chlorineDosageG?: number;
  contactTimeMinutes?: number;
  sourceFrcMgL?: number;
  sourceTurbidityNtu?: number;
  topHatchSealId?: string;
  dischargeValveSealId?: string;
  departedAt?: string;
  status: DispatchTrip['status'];
  createdAt?: string;
}

export interface BeneficiaryTripDTO {
  id: string;
  clientWaybillRef?: string;
  beneficiaryId: number;
  beneficiaryName: string;
  carrierLabel: 'Vendor Fleet';
  topHatchSealId?: string;
  dischargeValveSealId?: string;
  sealsIntact?: boolean;
  deliveryFrcMgL?: number;
  deliveryTurbidityNtu?: number;
  tasteOk?: boolean;
  visualOk?: boolean;
  smellOk?: boolean;
  volumeReceivedL?: number;
  beneficiaryStatus: DispatchTrip['beneficiaryStatus'];
  beneficiaryConfirmedAt?: string;
  beneficiaryNotes?: string;
  status: DispatchTrip['status'];
  etaAt?: string;
  arrivedAt?: string;
  createdAt?: string;
}

/** Strips ALL subcontractor, tanker, driver, source-owner, and cost/margin fields. */
export function projectTripForClient(
  trip: DispatchTrip,
  facility?: HealthFacility,
): ClientTripDTO {
  return {
    id: trip.id,
    clientWaybillRef: trip.clientWaybillRef,
    planId: trip.planId,
    beneficiaryId: trip.beneficiaryId,
    beneficiaryName: facility?.name ?? `Facility #${trip.beneficiaryId}`,
    clientId: trip.clientId,
    contractId: trip.contractId,
    carrierLabel: 'Vendor Fleet',
    volumeLoadedL: trip.volumeLoadedL,
    volumeReceivedL: trip.volumeReceivedL,
    sealsIntact: trip.sealsIntact,
    deliveryFrcMgL: trip.deliveryFrcMgL,
    deliveryTurbidityNtu: trip.deliveryTurbidityNtu,
    tasteOk: trip.tasteOk,
    visualOk: trip.visualOk,
    smellOk: trip.smellOk,
    beneficiaryStatus: trip.beneficiaryStatus,
    beneficiaryConfirmedAt: trip.beneficiaryConfirmedAt,
    beneficiaryNotes: trip.beneficiaryNotes,
    status: trip.status,
    clientInvoiceGreenLight: trip.clientInvoiceGreenLight,
    etaAt: trip.etaAt,
    departedAt: trip.departedAt,
    arrivedAt: trip.arrivedAt,
    createdAt: trip.createdAt,
  };
}

/** Strips ALL client, contract, clientWaybillRef, LTA rate, invoice, and margin fields. */
export function projectTripForSubcontractor(
  trip: DispatchTrip,
  source?: WaterSource,
  tanker?: FleetTanker,
  facility?: HealthFacility,
): SubcontractorTripDTO {
  return {
    id: trip.id,
    subJobRef: trip.subJobRef,
    sourceId: trip.sourceId,
    sourceCode: source?.code ?? trip.sourceId,
    sourceName: source?.name ?? 'Authorized Source',
    pickupGovernorate: source?.governorate ?? 'Assigned Hub',
    dropPointCode: `SITE-${trip.beneficiaryId}`,
    dropGovernorate: facility?.governorate ?? 'Assigned Zone',
    dropDistrict: facility?.district ?? 'Sector',
    subcontractorId: trip.subcontractorId,
    tankerId: trip.tankerId,
    plateNo: tanker?.plateNo ?? trip.tankerId,
    driverName: trip.driverName,
    driverPhone: trip.driverPhone,
    f04Ok: Boolean(trip.f04Ok),
    f04CheckedAt: trip.f04CheckedAt,
    volumeLoadedL: trip.volumeLoadedL,
    chlorineMethod: trip.chlorineMethod,
    chlorineDosageG: trip.chlorineDosageG,
    contactTimeMinutes: trip.contactTimeMinutes,
    sourceFrcMgL: trip.sourceFrcMgL,
    sourceTurbidityNtu: trip.sourceTurbidityNtu,
    topHatchSealId: trip.topHatchSealId,
    dischargeValveSealId: trip.dischargeValveSealId,
    departedAt: trip.departedAt,
    arrivedAt: trip.arrivedAt,
    sealsIntact: trip.sealsIntact,
    volumeReceivedL: trip.volumeReceivedL,
    status: trip.status,
    subcontractorPayoutStatus: trip.subcontractorPayoutStatus,
    etaAt: trip.etaAt,
    createdAt: trip.createdAt,
  };
}

/** Strips ALL client identities, LTA pricing, subcontractor commercial terms, and beneficiary names. */
export function projectTripForSource(
  trip: DispatchTrip,
  source?: WaterSource,
): SourceTripDTO {
  return {
    id: trip.id,
    subJobRef: trip.subJobRef,
    sourceId: trip.sourceId,
    sourceCode: source?.code ?? trip.sourceId,
    volumeLoadedL: trip.volumeLoadedL,
    chlorineMethod: trip.chlorineMethod,
    chlorineDosageG: trip.chlorineDosageG,
    contactTimeMinutes: trip.contactTimeMinutes,
    sourceFrcMgL: trip.sourceFrcMgL,
    sourceTurbidityNtu: trip.sourceTurbidityNtu,
    topHatchSealId: trip.topHatchSealId,
    dischargeValveSealId: trip.dischargeValveSealId,
    departedAt: trip.departedAt,
    status: trip.status,
    createdAt: trip.createdAt,
  };
}

/** Strips ALL subcontractor, source-owner, driver, and financial/rate fields. */
export function projectTripForBeneficiary(
  trip: DispatchTrip,
  facility?: HealthFacility,
): BeneficiaryTripDTO {
  return {
    id: trip.id,
    clientWaybillRef: trip.clientWaybillRef,
    beneficiaryId: trip.beneficiaryId,
    beneficiaryName: facility?.name ?? `Facility #${trip.beneficiaryId}`,
    carrierLabel: 'Vendor Fleet',
    topHatchSealId: trip.topHatchSealId,
    dischargeValveSealId: trip.dischargeValveSealId,
    sealsIntact: trip.sealsIntact,
    deliveryFrcMgL: trip.deliveryFrcMgL,
    deliveryTurbidityNtu: trip.deliveryTurbidityNtu,
    tasteOk: trip.tasteOk,
    visualOk: trip.visualOk,
    smellOk: trip.smellOk,
    volumeReceivedL: trip.volumeReceivedL,
    beneficiaryStatus: trip.beneficiaryStatus,
    beneficiaryConfirmedAt: trip.beneficiaryConfirmedAt,
    beneficiaryNotes: trip.beneficiaryNotes,
    status: trip.status,
    etaAt: trip.etaAt,
    arrivedAt: trip.arrivedAt,
    createdAt: trip.createdAt,
  };
}

export function projectWaterSourceForRole(
  source: WaterSource,
  role: WtsPortalRole,
): Partial<WaterSource> {
  if (role === 'vendor_admin') return { ...source };
  if (role === 'water_source_portal') {
    return {
      id: source.id,
      name: source.name,
      code: source.code,
      governorate: source.governorate,
      district: source.district,
      gpsLat: source.gpsLat,
      gpsLng: source.gpsLng,
      authorityApprovalNo: source.authorityApprovalNo,
      dailyCapacityM3: source.dailyCapacityM3,
      costPerM3Usd: source.costPerM3Usd,
      approvalStatus: source.approvalStatus,
      isBackup: source.isBackup,
      createdAt: source.createdAt,
    };
  }
  if (role === 'client_portal') {
    return {
      id: source.id,
      code: source.code,
      governorate: source.governorate,
      district: source.district,
      dailyCapacityM3: source.dailyCapacityM3,
      approvalStatus: source.approvalStatus,
      isBackup: source.isBackup,
    };
  }
  if (role === 'subcontractor_portal') {
    return {
      id: source.id,
      code: source.code,
      name: source.name,
      governorate: source.governorate,
      district: source.district,
      gpsLat: source.gpsLat,
      gpsLng: source.gpsLng,
      approvalStatus: source.approvalStatus,
    };
  }
  return {};
}

export function projectQualityTestForRole(
  test: WaterQualityTest,
  role: WtsPortalRole,
): Partial<WaterQualityTest> {
  if (role === 'vendor_admin') return { ...test };
  if (role === 'client_portal') {
    return {
      id: test.id,
      sourceId: test.sourceId,
      clientId: test.clientId,
      contractId: test.contractId,
      testType: test.testType,
      ph: test.ph,
      turbidityNtu: test.turbidityNtu,
      frcMgL: test.frcMgL,
      tds: test.tds,
      fecalColiformCfu: test.fecalColiformCfu,
      labName: test.labName,
      certificateRef: test.certificateRef,
      clientApprovalStatus: test.clientApprovalStatus,
      clientApprovedAt: test.clientApprovedAt,
      expiresAt: test.expiresAt,
      createdAt: test.createdAt,
    };
  }
  if (role === 'water_source_portal') {
    return {
      id: test.id,
      sourceId: test.sourceId,
      testType: test.testType,
      ph: test.ph,
      turbidityNtu: test.turbidityNtu,
      frcMgL: test.frcMgL,
      tds: test.tds,
      fecalColiformCfu: test.fecalColiformCfu,
      labName: test.labName,
      certificateRef: test.certificateRef,
      clientApprovalStatus: test.clientApprovalStatus,
      expiresAt: test.expiresAt,
      createdAt: test.createdAt,
    };
  }
  return {};
}

export function projectSettlementForRole(
  entry: SettlementLedgerEntry,
  role: WtsPortalRole,
): Partial<SettlementLedgerEntry> {
  if (role === 'vendor_admin') return { ...entry };
  if (role === 'client_portal') {
    return {
      id: entry.id,
      tripId: entry.tripId,
      clientInvoiceId: entry.clientInvoiceId,
      clientId: entry.clientId,
      vendorBankAccountId: entry.vendorBankAccountId,
      clientAmountUsd: entry.clientAmountUsd,
      clientInvoiceGreenLight: entry.clientInvoiceGreenLight,
      referenceNo: entry.referenceNo,
      updatedAt: entry.updatedAt,
    };
  }
  if (role === 'subcontractor_portal') {
    return {
      id: entry.id,
      tripId: entry.tripId,
      subcontractorInvoiceId: entry.subcontractorInvoiceId,
      subcontractorId: entry.subcontractorId,
      subcontractorBankAccountId: entry.subcontractorBankAccountId,
      subcontractorAmountUsd: entry.subcontractorAmountUsd,
      subcontractorPayoutStatus: entry.subcontractorPayoutStatus,
      referenceNo: entry.referenceNo,
      updatedAt: entry.updatedAt,
    };
  }
  return {};
}

export function projectBankAccountForRole(
  account: BankAccount,
  role: WtsPortalRole,
  actorSubcontractorId?: string,
): BankAccount | null {
  if (role === 'vendor_admin') return { ...account };
  if (role === 'client_portal' && account.ownerType === 'vendor' && account.isActive) {
    return { ...account };
  }
  if (
    role === 'subcontractor_portal' &&
    account.ownerType === 'subcontractor' &&
    account.ownerId === actorSubcontractorId
  ) {
    return { ...account };
  }
  return null;
}

export function projectUserSafe(user: TenantUser): Omit<TenantUser, 'createdAt'> & {
  createdAt: string;
  canonicalRole: WtsPortalRole | null;
} {
  return {
    id: user.id,
    email: user.email,
    fullName: user.fullName,
    role: user.role,
    canonicalRole: normalizeWtsRole(user.role),
    orgName: user.orgName,
    vendorId: user.vendorId,
    clientId: user.clientId,
    subcontractorId: user.subcontractorId,
    sourceId: user.sourceId,
    beneficiaryId: user.beneficiaryId,
    createdByUserId: user.createdByUserId,
    isActive: user.isActive,
    createdAt: user.createdAt,
  };
}

// ---------------------------------------------------------------------------
// 3. Hierarchical Provisioning & Compliance Gates
// ---------------------------------------------------------------------------

export function canProvisionPortalRole(
  actorRole: AnyPortalRole,
  actorClientId: string | undefined,
  targetRole: AnyPortalRole,
  targetClientId: string | undefined,
): boolean {
  const actorNorm = normalizeWtsRole(actorRole);
  const targetNorm = normalizeWtsRole(targetRole);
  if (!actorNorm || !targetNorm) return false;
  if (actorNorm === 'vendor_admin') return true;
  if (
    actorNorm === 'client_portal' &&
    targetNorm === 'beneficiary_portal' &&
    Boolean(actorClientId) &&
    Boolean(targetClientId) &&
    actorClientId === targetClientId
  ) {
    return true;
  }
  return false;
}

export interface GateCheckResult {
  allowed: boolean;
  reasons: string[];
}

export function checkWaterQualityTestBounds(test: {
  ph?: number;
  turbidityNtu?: number;
  frcMgL?: number;
  fecalColiformCfu?: number;
}): GateCheckResult {
  const reasons: string[] = [];
  if (test.ph !== undefined && (test.ph < PH_MIN || test.ph > PH_MAX)) {
    reasons.push(`pH ${test.ph} is outside ${PH_MIN}–${PH_MAX}.`);
  }
  if (test.turbidityNtu !== undefined && test.turbidityNtu >= TURBIDITY_MAX_NTU) {
    reasons.push(`Turbidity ${test.turbidityNtu} NTU must be strictly < ${TURBIDITY_MAX_NTU} NTU.`);
  }
  if (test.frcMgL !== undefined && (test.frcMgL < FRC_MIN_MG_L || test.frcMgL > FRC_MAX_MG_L)) {
    reasons.push(`FRC ${test.frcMgL} mg/L is outside ${FRC_MIN_MG_L}–${FRC_MAX_MG_L} mg/L.`);
  }
  if (
    test.fecalColiformCfu !== undefined &&
    test.fecalColiformCfu > FECAL_COLIFORM_MAX_CFU
  ) {
    reasons.push(`Fecal coliform must be 0 CFU/100mL (got ${test.fecalColiformCfu}).`);
  }
  return { allowed: reasons.length === 0, reasons };
}

export function checkSourceApprovalGate(
  source: WaterSource | undefined,
  tests: WaterQualityTest[],
  clientId: string,
  todayIso = new Date().toISOString().slice(0, 10),
): GateCheckResult {
  const reasons: string[] = [];
  if (!source) {
    return { allowed: false, reasons: ['Selected water source does not exist.'] };
  }
  if (source.approvalStatus !== 'approved') {
    reasons.push(
      `Source ${source.code} status is '${source.approvalStatus}' (must be client-approved).`,
    );
  }
  const hasValidTest = tests.some(
    (t) =>
      t.sourceId === source.id &&
      t.clientId === clientId &&
      t.clientApprovalStatus === 'approved' &&
      (!t.expiresAt || t.expiresAt >= todayIso),
  );
  if (!hasValidTest) {
    reasons.push(`No unexpired client-approved lab certificate found for ${source.code}.`);
  }
  return { allowed: reasons.length === 0, reasons };
}

export function checkTankerReadinessGate(
  tanker: FleetTanker | undefined,
  todayIso = new Date().toISOString().slice(0, 10),
): GateCheckResult {
  const reasons: string[] = [];
  if (!tanker) {
    return { allowed: false, reasons: ['Selected tanker does not exist.'] };
  }
  if (!tanker.active) {
    reasons.push(`Tanker ${tanker.plateNo} is inactive / isolated.`);
  }
  if (tanker.quarterlyF01Status !== 'pass') {
    reasons.push(`Tanker ${tanker.plateNo} F-01 status is '${tanker.quarterlyF01Status}'.`);
  }
  if (tanker.quarterlyF01Due && tanker.quarterlyF01Due < todayIso) {
    reasons.push(`Tanker ${tanker.plateNo} quarterly F-01 expired on ${tanker.quarterlyF01Due}.`);
  }
  if (tanker.nextSterilizationDue && tanker.nextSterilizationDue < todayIso) {
    reasons.push(
      `Tanker ${tanker.plateNo} sterilization expired on ${tanker.nextSterilizationDue}.`,
    );
  }
  return { allowed: reasons.length === 0, reasons };
}

export function checkF05Gate(params: {
  f04Ok: boolean;
  contactTimeMinutes: number;
  sourceFrcMgL: number;
  sourceTurbidityNtu: number;
  topHatchSealId: string;
  dischargeValveSealId: string;
}): GateCheckResult {
  const reasons: string[] = [];
  if (!params.f04Ok) {
    reasons.push('F-04 pre-loading tanker hygiene checklist must pass first.');
  }
  if (params.contactTimeMinutes < MIN_CONTACT_TIME_MINUTES) {
    reasons.push(`Minimum ${MIN_CONTACT_TIME_MINUTES} minutes chlorine contact time required.`);
  }
  if (params.sourceFrcMgL < FRC_MIN_MG_L || params.sourceFrcMgL > FRC_MAX_MG_L) {
    reasons.push(`Post-contact FRC must be ${FRC_MIN_MG_L}–${FRC_MAX_MG_L} mg/L.`);
  }
  if (params.sourceTurbidityNtu >= TURBIDITY_MAX_NTU) {
    reasons.push(`Source turbidity must be strictly < ${TURBIDITY_MAX_NTU} NTU.`);
  }
  if (!params.topHatchSealId.trim() || !params.dischargeValveSealId.trim()) {
    reasons.push('Both top hatch and discharge valve tamper seal IDs are required.');
  }
  return { allowed: reasons.length === 0, reasons };
}

export interface ReceiptEvaluation {
  accepted: boolean;
  triggersCapa: boolean;
  isolateAssets: boolean;
  incidentTypes: CapaIncidentType[];
  reasons: string[];
  generatedCapas: CapaIncident[];
}

export function evaluateBeneficiaryReceipt(params: {
  trip: DispatchTrip;
  decision: 'confirmed' | 'rejected';
  sealsIntact: boolean;
  deliveryFrcMgL: number;
  deliveryTurbidityNtu: number;
  tasteOk: boolean;
  visualOk: boolean;
  smellOk: boolean;
  volumeReceivedL: number;
  notes?: string;
}): ReceiptEvaluation {
  const {
    trip,
    decision,
    sealsIntact,
    deliveryFrcMgL,
    deliveryTurbidityNtu,
    tasteOk,
    visualOk,
    smellOk,
    volumeReceivedL,
  } = params;

  const incidentTypes: CapaIncidentType[] = [];
  const reasons: string[] = [];

  if (!sealsIntact) {
    incidentTypes.push('seal_broken');
    reasons.push('Tamper seal integrity check failed.');
  }
  if (
    deliveryFrcMgL < FRC_MIN_MG_L ||
    deliveryFrcMgL > FRC_MAX_MG_L ||
    deliveryTurbidityNtu >= TURBIDITY_MAX_NTU ||
    !tasteOk ||
    !visualOk ||
    !smellOk
  ) {
    incidentTypes.push('water_quality');
    reasons.push(
      `Water quality failure (FRC ${deliveryFrcMgL} mg/L, Turbidity ${deliveryTurbidityNtu} NTU, sensory check).`,
    );
  }
  if (
    trip.volumeLoadedL &&
    volumeReceivedL < trip.volumeLoadedL * SHORT_VOLUME_TOLERANCE_RATIO
  ) {
    incidentTypes.push('short_volume');
    reasons.push(
      `Short volume received (${volumeReceivedL.toLocaleString()} L vs ${trip.volumeLoadedL.toLocaleString()} L loaded).`,
    );
  }

  const now = new Date();
  const dueAt = new Date(now.getTime() + DEFAULT_CAPA_SLA_HOURS * 3600 * 1000).toISOString();
  const accepted = decision === 'confirmed' && incidentTypes.length === 0;
  const triggersCapa = decision === 'rejected' || incidentTypes.length > 0;
  const isolateAssets =
    incidentTypes.includes('water_quality') || incidentTypes.includes('seal_broken');

  const finalTypes: CapaIncidentType[] =
    incidentTypes.length > 0 ? incidentTypes : decision === 'rejected' ? ['water_quality'] : [];

  const generatedCapas: CapaIncident[] = finalTypes.map((incidentType, idx) => ({
    id: `capa-${Date.now()}-${idx}`,
    tripId: trip.id,
    sourceId: trip.sourceId,
    tankerId: trip.tankerId,
    incidentType,
    severity: incidentType === 'short_volume' ? 'medium' : 'high',
    slaHours: DEFAULT_CAPA_SLA_HOURS,
    rootCause: reasons[idx] || params.notes || 'Rejected during beneficiary receipt verification.',
    correctiveAction:
      incidentType === 'water_quality'
        ? 'Asset isolated pending lab retest and tanker re-sterilization.'
        : incidentType === 'seal_broken'
          ? 'Tanker isolated pending chain-of-custody investigation.'
          : 'Reconcile trip volume discrepancy before payout.',
    status: 'open',
    dueAt,
    createdAt: now.toISOString(),
  }));

  return {
    accepted,
    triggersCapa,
    isolateAssets,
    incidentTypes: finalTypes,
    reasons,
    generatedCapas,
  };
}

export function getBackupFleetStats(tankers: FleetTanker[]): {
  total: number;
  active: number;
  backup: number;
  backupRatioPct: number;
  meetsTarget: boolean;
  expiredF01: number;
} {
  const today = new Date().toISOString().slice(0, 10);
  const total = tankers.length;
  const active = tankers.filter((t) => t.active).length;
  const backup = tankers.filter((t) => t.isBackupFleet).length;
  const backupRatioPct = total > 0 ? round2((backup / total) * 100) : 0;
  const expiredF01 = tankers.filter(
    (t) =>
      t.quarterlyF01Status !== 'pass' ||
      (Boolean(t.quarterlyF01Due) && (t.quarterlyF01Due ?? '') < today),
  ).length;
  return {
    total,
    active,
    backup,
    backupRatioPct,
    meetsTarget: backupRatioPct >= 25,
    expiredF01,
  };
}

export function createAuditEntry(params: {
  tenantId: string;
  actorUserId?: string;
  actorRole: AnyPortalRole | 'super_admin';
  action: string;
  resourceType: string;
  resourceId?: string;
  targetRole?: string;
  outcome: AuditOutcome;
  reason?: string;
}): AccessAuditLog {
  return {
    id: `aud-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    tenantId: params.tenantId,
    actorUserId: params.actorUserId,
    actorRole: params.actorRole,
    action: params.action,
    resourceType: params.resourceType,
    resourceId: params.resourceId,
    targetRole: params.targetRole,
    outcome: params.outcome,
    reason: params.reason,
    createdAt: new Date().toISOString(),
  };
}
