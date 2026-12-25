import {
  DispatchTrip,
  FleetTanker,
  HealthFacility,
  MonthlyPlan,
  SettlementLedgerEntry,
  TenantWorkspaceData,
  WaterQualityTest,
  WaterSource,
  WtsPortalRole,
} from '../types/erp';
import {
  projectQualityTestForRole,
  projectSettlementForRole,
  projectTripForBeneficiary,
  projectTripForClient,
  projectTripForSource,
  projectTripForSubcontractor,
  projectWaterSourceForRole,
} from './wtsFivePortal';

export type OperationalFormCode =
  | 'F-01'
  | 'F-02'
  | 'F-03'
  | 'F-04'
  | 'F-05'
  | 'F-06'
  | 'F-07'
  | 'F-08'
  | 'F-09';

export interface OperationalFormMeta {
  code: OperationalFormCode;
  title: string;
  shortTitle: string;
  description: string;
  allowedRoles: WtsPortalRole[];
  redactionNote: string;
}

export const OPERATIONAL_FORMS: OperationalFormMeta[] = [
  {
    code: 'F-01',
    title: 'Quarterly Tanker Inspection',
    shortTitle: 'Tanker Inspection',
    description: 'Structural, coating, hatch/valve hygiene, pass/fail/expired & isolation status.',
    allowedRoles: ['vendor_admin', 'subcontractor_portal'],
    redactionNote: 'Scoped to Prime Vendor or own subcontractor fleet only.',
  },
  {
    code: 'F-02',
    title: 'Water Source Agreement & Authority Approval',
    shortTitle: 'Source Approval',
    description: 'Permit reference, capacity, lab approval state, and backup classification.',
    allowedRoles: ['vendor_admin', 'water_source_portal', 'client_portal'],
    redactionNote: 'Owner details and wellhead pricing are stripped from Client Portal.',
  },
  {
    code: 'F-03',
    title: 'Implementation Plan & Monthly Targets',
    shortTitle: 'Monthly Plan',
    description: 'Target volumes per beneficiary facility, approved source code, and schedule status.',
    allowedRoles: ['vendor_admin', 'client_portal', 'beneficiary_portal'],
    redactionNote: 'Subcontractor identity is stripped from Client & Beneficiary views.',
  },
  {
    code: 'F-04',
    title: 'Transport Truck Readiness Checklist',
    shortTitle: 'Readiness Check',
    description: 'Pre-loading inspection confirmation, hygiene check, timestamp, and tanker plate.',
    allowedRoles: ['vendor_admin', 'subcontractor_portal'],
    redactionNote: 'Client names, contracts, and LTA rates are excluded.',
  },
  {
    code: 'F-05',
    title: 'Filling & SOP-01 Chlorination Record',
    shortTitle: 'SOP-01 Filling',
    description: 'Volume loaded, chlorine method & dose, contact time (≥30 min), FRC, turbidity, seal IDs.',
    allowedRoles: ['vendor_admin', 'water_source_portal', 'subcontractor_portal'],
    redactionNote: 'Water Source sees extraction & dosing only; no client or destination names.',
  },
  {
    code: 'F-06',
    title: 'Delivery & Beneficiary Receipt Inspection',
    shortTitle: 'Beneficiary Receipt',
    description: 'Seal match, FRC, turbidity, taste/visual/smell checks, received volume & decision.',
    allowedRoles: ['vendor_admin', 'client_portal', 'beneficiary_portal'],
    redactionNote: 'Carrier anonymized to Vendor Fleet; subcontractor/source/driver fields stripped.',
  },
  {
    code: 'F-07',
    title: 'Transport & Movement Log',
    shortTitle: 'Movement Log',
    description: 'Dispatch, departure, arrival, seal chain-of-custody, and delivery status log.',
    allowedRoles: ['vendor_admin', 'subcontractor_portal', 'client_portal'],
    redactionNote: 'Client sees Client Waybill & Vendor Fleet; Subcontractor sees Job Ref & SITE code.',
  },
  {
    code: 'F-08',
    title: 'Daily / Monthly Achievement Mapping',
    shortTitle: 'Achievement Map',
    description: 'Planned vs delivered volume achievement rate across facilities and periods.',
    allowedRoles: ['vendor_admin', 'client_portal', 'beneficiary_portal'],
    redactionNote: 'Financial margins and subcontractor payouts are stripped outside Vendor Admin.',
  },
  {
    code: 'F-09',
    title: 'Official Service Invoice',
    shortTitle: 'Service Invoice',
    description: 'Payable service invoice gated on Beneficiary confirmation + Client Green Light.',
    allowedRoles: ['vendor_admin', 'client_portal'],
    redactionNote: 'Strict gate: locked until beneficiary receipt is confirmed AND client green-lit.',
  },
];

export function getAllowedFormsForRole(role: WtsPortalRole): OperationalFormMeta[] {
  return OPERATIONAL_FORMS.filter((f) => f.allowedRoles.includes(role));
}

export interface FormF09GateResult {
  eligible: boolean;
  reasons: string[];
}

/** Strict F-09 Official Service Invoice gate: requires beneficiary confirmation + client green light. */
export function canIssueFormF09(trip: DispatchTrip | undefined): FormF09GateResult {
  if (!trip) {
    return { eligible: false, reasons: ['No dispatch trip selected.'] };
  }
  const reasons: string[] = [];
  if (trip.beneficiaryStatus !== 'confirmed') {
    reasons.push(
      `Beneficiary receipt is '${trip.beneficiaryStatus}' (must be 'confirmed').`,
    );
  }
  const gl = trip.clientInvoiceGreenLight ?? 'locked';
  if (gl !== 'green_lit' && gl !== 'invoiced' && gl !== 'paid') {
    reasons.push(
      `Client invoice green-light status is '${gl}' (must be 'green_lit', 'invoiced', or 'paid').`,
    );
  }
  if (trip.sealsIntact === false) {
    reasons.push('Tamper seal check failed; invoice blocked pending CAPA resolution.');
  }
  return { eligible: reasons.length === 0, reasons };
}

export interface ScopedFormRecordSet {
  role: WtsPortalRole;
  tankers: FleetTanker[];
  sources: Array<Partial<WaterSource>>;
  qualityTests: Array<Partial<WaterQualityTest>>;
  plans: Array<{
    id: string;
    monthYyyyMm: string;
    beneficiaryId: number;
    beneficiaryName: string;
    targetLiters: number;
    deliveredLiters: number;
    achievementPct: number;
    sourceCode: string;
    status: MonthlyPlan['status'];
    contractId?: string;
    subcontractorId?: string;
  }>;
  trips: Array<Record<string, unknown>>;
  settlements: Array<Partial<SettlementLedgerEntry>>;
  f09Trips: Array<{
    tripId: string;
    waybillRef: string;
    beneficiaryName: string;
    volumeL: number;
    beneficiaryStatus: DispatchTrip['beneficiaryStatus'];
    greenLightStatus: string;
    eligible: boolean;
    reasons: string[];
    amountUsd?: number;
  }>;
}

export interface FormScopeContext {
  role: WtsPortalRole;
  clientId?: string;
  subcontractorId?: string;
  sourceId?: string;
  beneficiaryId?: number;
}

/** Projects all business form records strictly through the role's zero-knowledge DTO firewall. */
export function buildScopedFormRecords(
  workspace: TenantWorkspaceData,
  ctx: FormScopeContext,
): ScopedFormRecordSet {
  const { role, clientId, subcontractorId, sourceId, beneficiaryId } = ctx;
  const allSources = workspace.waterSources ?? [];
  const allTests = workspace.waterQualityTests ?? [];
  const allTankers = workspace.fleetTankers ?? [];
  const allPlans = workspace.monthlyPlans ?? [];
  const allTrips = workspace.dispatchTrips ?? [];
  const allSettlements = workspace.settlementLedger ?? [];

  const findFacility = (id: number): HealthFacility | undefined =>
    workspace.facilities.find((f) => f.id === id);
  const findSource = (id: string): WaterSource | undefined =>
    allSources.find((s) => s.id === id);
  const findTanker = (id: string): FleetTanker | undefined =>
    allTankers.find((t) => t.id === id);

  // Tankers (F-01 / F-04)
  const tankers =
    role === 'vendor_admin'
      ? allTankers
      : role === 'subcontractor_portal'
        ? allTankers.filter((t) => t.subcontractorId === subcontractorId)
        : [];

  // Sources (F-02)
  const filteredSources =
    role === 'vendor_admin'
      ? allSources
      : role === 'water_source_portal'
        ? allSources.filter((s) => s.id === sourceId)
        : role === 'client_portal'
          ? allSources
          : [];
  const sources = filteredSources.map((s) => projectWaterSourceForRole(s, role));

  // Quality tests (F-02)
  const filteredTests =
    role === 'vendor_admin'
      ? allTests
      : role === 'water_source_portal'
        ? allTests.filter((t) => t.sourceId === sourceId)
        : role === 'client_portal'
          ? allTests.filter((t) => t.clientId === clientId)
          : [];
  const qualityTests = filteredTests.map((t) => projectQualityTestForRole(t, role));

  // Trips (F-04/F-05/F-06/F-07)
  const scopedRawTrips =
    role === 'vendor_admin'
      ? allTrips
      : role === 'water_source_portal'
        ? allTrips.filter((t) => t.sourceId === sourceId)
        : role === 'subcontractor_portal'
          ? allTrips.filter((t) => t.subcontractorId === subcontractorId)
          : role === 'client_portal'
            ? allTrips.filter((t) => t.clientId === clientId)
            : allTrips.filter((t) => t.beneficiaryId === beneficiaryId);

  const trips: Array<Record<string, unknown>> = scopedRawTrips.map((t) => {
    const fac = findFacility(t.beneficiaryId);
    const src = findSource(t.sourceId);
    const tnk = findTanker(t.tankerId);
    if (role === 'client_portal') {
      return projectTripForClient(t, fac) as unknown as Record<string, unknown>;
    }
    if (role === 'subcontractor_portal') {
      return projectTripForSubcontractor(t, src, tnk, fac) as unknown as Record<string, unknown>;
    }
    if (role === 'water_source_portal') {
      return projectTripForSource(t, src) as unknown as Record<string, unknown>;
    }
    if (role === 'beneficiary_portal') {
      return projectTripForBeneficiary(t, fac) as unknown as Record<string, unknown>;
    }
    return {
      ...t,
      beneficiaryName: fac?.name ?? `Facility #${t.beneficiaryId}`,
      sourceCode: src?.code ?? t.sourceId,
      plateNo: tnk?.plateNo ?? t.tankerId,
    };
  });

  // Plans & Achievement Mapping (F-03 / F-08)
  const scopedPlans =
    role === 'vendor_admin'
      ? allPlans
      : role === 'client_portal'
        ? allPlans.filter((p) => p.clientId === clientId)
        : role === 'beneficiary_portal'
          ? allPlans.filter((p) => p.beneficiaryId === beneficiaryId)
          : [];

  const plans: ScopedFormRecordSet['plans'] = scopedPlans.map((p) => {
    const fac = findFacility(p.beneficiaryId);
    const src = p.approvedSourceId ? findSource(p.approvedSourceId) : undefined;
    const deliveredFromTrips = allTrips
      .filter(
        (t) =>
          t.beneficiaryId === p.beneficiaryId &&
          t.beneficiaryStatus === 'confirmed',
      )
      .reduce((sum, t) => sum + (t.volumeReceivedL ?? t.volumeLoadedL ?? 0), 0);
    const deliveredFromLog = workspace.deliveries
      .filter((d) => !d.deletedAt && d.facilityId === p.beneficiaryId)
      .reduce((sum, d) => sum + (d.qtyLiters ?? 0), 0);
    const deliveredLiters = deliveredFromTrips > 0 ? deliveredFromTrips : deliveredFromLog;
    const achievementPct =
      p.targetLiters > 0 ? Math.min(100, Math.round((deliveredLiters / p.targetLiters) * 100)) : 0;

    const base = {
      id: p.id,
      monthYyyyMm: p.monthYyyyMm,
      beneficiaryId: p.beneficiaryId,
      beneficiaryName: fac?.name ?? `Facility #${p.beneficiaryId}`,
      targetLiters: p.targetLiters,
      deliveredLiters,
      achievementPct,
      sourceCode: src?.code ?? 'TBD',
      status: p.status,
    };
    if (role === 'vendor_admin') {
      return {
        ...base,
        contractId: p.contractId,
        subcontractorId: p.assignedSubcontractorId,
      };
    }
    if (role === 'client_portal') {
      return {
        ...base,
        contractId: p.contractId,
      };
    }
    return base;
  });

  // Live auto-hydration of F-03 / F-08 from active facilities & daily deliveries when monthlyPlans is empty
  if (
    plans.length === 0 &&
    (role === 'vendor_admin' || role === 'client_portal' || role === 'beneficiary_portal')
  ) {
    const currentMonth = new Date().toISOString().slice(0, 7);
    const scopedFacilities = workspace.facilities.filter((f) => {
      if (role === 'client_portal' && clientId && f.clientId && f.clientId !== clientId) return false;
      if (role === 'beneficiary_portal' && beneficiaryId && f.id !== beneficiaryId) return false;
      return true;
    });
    const defaultSourceCode = allSources[0]?.code ?? 'SRC-ACTIVE';
    for (const fac of scopedFacilities) {
      const targetLiters = Math.max(0, Number(fac.monthlyLiters ?? 0));
      const deliveredLiters = workspace.deliveries
        .filter((d) => !d.deletedAt && d.facilityId === fac.id)
        .reduce((sum, d) => sum + Number(d.qtyLiters ?? 0), 0);
      const achievementPct =
        targetLiters > 0 ? Math.min(100, Math.round((deliveredLiters / targetLiters) * 100)) : 0;
      const hydratedBase = {
        id: `live-plan-${fac.id}`,
        monthYyyyMm: currentMonth,
        beneficiaryId: fac.id,
        beneficiaryName: fac.name,
        targetLiters,
        deliveredLiters,
        achievementPct,
        sourceCode: defaultSourceCode,
        status: (achievementPct >= 100 ? 'completed' : 'active') as MonthlyPlan['status'],
      };
      if (role === 'vendor_admin') {
        plans.push({
          ...hydratedBase,
          contractId: fac.contractId,
        });
      } else if (role === 'client_portal') {
        plans.push({
          ...hydratedBase,
          contractId: fac.contractId,
        });
      } else {
        plans.push(hydratedBase);
      }
    }
  }

  // Settlements (redacted per role)
  const filteredSettlements =
    role === 'vendor_admin'
      ? allSettlements
      : role === 'client_portal'
        ? allSettlements.filter((s) => s.clientId === clientId)
        : role === 'subcontractor_portal'
          ? allSettlements.filter((s) => s.subcontractorId === subcontractorId)
          : [];
  const settlements = filteredSettlements.map((s) => projectSettlementForRole(s, role));

  // F-09 Official Service Invoice readiness & gate evaluation
  const f09EligiblePool =
    role === 'vendor_admin' || role === 'client_portal' ? scopedRawTrips : [];
  const f09Trips = f09EligiblePool.map((t) => {
    const gate = canIssueFormF09(t);
    const fac = findFacility(t.beneficiaryId);
    const ledger = allSettlements.find((s) => s.tripId === t.id);
    return {
      tripId: t.id,
      waybillRef:
        role === 'vendor_admin'
          ? t.waybillNo
          : t.clientWaybillRef ?? t.id,
      beneficiaryName: fac?.name ?? `Facility #${t.beneficiaryId}`,
      volumeL: t.volumeReceivedL ?? t.volumeLoadedL ?? 0,
      beneficiaryStatus: t.beneficiaryStatus,
      greenLightStatus: t.clientInvoiceGreenLight ?? 'locked',
      eligible: gate.eligible,
      reasons: gate.reasons,
      amountUsd: ledger?.clientAmountUsd,
    };
  });

  // Live auto-hydration of F-07 trips and F-09 rows from daily_deliveries when dispatchTrips is empty
  const activeDeliveries = workspace.deliveries.filter((d) => {
    if (d.deletedAt || d.qtyLiters <= 0) return false;
    const fac = findFacility(d.facilityId);
    if (role === 'client_portal' && clientId && fac?.clientId && fac.clientId !== clientId) return false;
    if (role === 'subcontractor_portal' && subcontractorId && d.subcontractorId && d.subcontractorId !== subcontractorId) return false;
    if (role === 'beneficiary_portal' && beneficiaryId && d.facilityId !== beneficiaryId) return false;
    return true;
  });

  if (trips.length === 0 && activeDeliveries.length > 0 && role !== 'water_source_portal') {
    for (const d of activeDeliveries.slice(0, 60)) {
      const fac = findFacility(d.facilityId);
      const baseRow: Record<string, unknown> = {
        id: String(d.id),
        waybillNo: d.waybillNo ?? `WB-${d.deliveryDate.replace(/-/g, '')}-F${d.facilityId}`,
        beneficiaryName: fac?.name ?? `Facility #${d.facilityId}`,
        volumeLoadedL: d.qtyLiters,
        volumeReceivedL: d.qtyLiters,
        deliveryFrcMgL: d.frcMgL ?? undefined,
        sealsIntact: d.podSigned ? true : undefined,
        beneficiaryStatus: d.podSigned ? 'confirmed' : 'pending',
        departedAt: d.deliveryDate,
        arrivedAt: d.deliveryDate,
        status: d.status === 'Verified' ? 'delivered' : 'in_transit',
        carrierLabel: 'Vendor Fleet',
      };
      if (role === 'subcontractor_portal') {
        trips.push({
          id: String(d.id),
          subJobRef: d.waybillNo ?? String(d.id),
          dropPointCode: `SITE-${d.facilityId}`,
          volumeLoadedL: d.qtyLiters,
          departedAt: d.deliveryDate,
          arrivedAt: d.deliveryDate,
          status: baseRow.status,
          f04Ok: d.status === 'Verified',
        });
      } else if (role === 'client_portal' || role === 'beneficiary_portal') {
        trips.push({
          id: String(d.id),
          clientWaybillRef: baseRow.waybillNo,
          beneficiaryName: baseRow.beneficiaryName,
          carrierLabel: 'Vendor Fleet',
          sealsIntact: baseRow.sealsIntact,
          deliveryFrcMgL: baseRow.deliveryFrcMgL,
          volumeReceivedL: d.qtyLiters,
          beneficiaryStatus: baseRow.beneficiaryStatus,
          departedAt: d.deliveryDate,
          arrivedAt: d.deliveryDate,
          status: baseRow.status,
        });
      } else {
        trips.push(baseRow);
      }
    }
  }

  if (
    f09Trips.length === 0 &&
    activeDeliveries.length > 0 &&
    (role === 'vendor_admin' || role === 'client_portal')
  ) {
    for (const d of activeDeliveries.slice(0, 60)) {
      const fac = findFacility(d.facilityId);
      const confirmed = Boolean(d.podSigned);
      const verified = d.status === 'Verified';
      const eligible = confirmed && verified;
      const reasons: string[] = [];
      if (!confirmed) reasons.push('Beneficiary POD is not yet signed.');
      if (!verified) reasons.push('Delivery is awaiting verification / client green-light.');
      const estRate = fac?.unitRateUsdM3 ?? 9.4;
      f09Trips.push({
        tripId: String(d.id),
        waybillRef: d.waybillNo ?? `WB-${d.deliveryDate.replace(/-/g, '')}-F${d.facilityId}`,
        beneficiaryName: fac?.name ?? `Facility #${d.facilityId}`,
        volumeL: d.qtyLiters,
        beneficiaryStatus: confirmed ? 'confirmed' : 'pending',
        greenLightStatus: verified ? 'green_lit' : 'locked',
        eligible,
        reasons,
        amountUsd: Number(((d.qtyLiters / 1000) * estRate).toFixed(2)),
      });
    }
  }

  return {
    role,
    tankers,
    sources,
    qualityTests,
    plans,
    trips,
    settlements,
    f09Trips,
  };
}
