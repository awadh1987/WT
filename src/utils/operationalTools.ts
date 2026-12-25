import {
  DailyDelivery,
  DispatchTrip,
  HealthFacility,
  TenantWorkspaceData,
  WtsPortalRole,
} from '../types/erp';
import {
  getIsoWeekNumber,
  isFrcWithinClientSpec,
  roundMoney,
} from './erpLogic';
import {
  FRC_MAX_MG_L,
  FRC_MIN_MG_L,
  TURBIDITY_MAX_NTU,
  projectTripForBeneficiary,
  projectTripForClient,
  projectTripForSource,
  projectTripForSubcontractor,
} from './wtsFivePortal';

export interface ToolScope {
  role: WtsPortalRole;
  clientId?: string;
  subcontractorId?: string;
  sourceId?: string;
  beneficiaryId?: number;
}

export type OperationalToolId =
  | 'dashboard'
  | 'sub-rate-card'
  | 'matrix'
  | 'periodic-reports'
  | 'waybill-log'
  | 'year-calendar';

export interface OperationalToolMeta {
  id: OperationalToolId;
  label: string;
  roles: WtsPortalRole[];
  description: string;
}

/**
 * RBAC matrix for the 6 restored operational tools.
 * Subcontractor Rate Card is strictly restricted to vendor_admin.
 */
export const OPERATIONAL_TOOLS: OperationalToolMeta[] = [
  {
    id: 'dashboard',
    label: 'Executive Dashboard',
    roles: ['vendor_admin', 'client_portal', 'subcontractor_portal'],
    description: 'Role-scoped KPIs, delivery volume, and compliance summaries.',
  },
  {
    id: 'sub-rate-card',
    label: 'Subcontractor Rate Card',
    roles: ['vendor_admin'],
    description: 'Dual-rate subcontractor cost cards and margin checks (Admin only).',
  },
  {
    id: 'matrix',
    label: 'Daily Delivery Log',
    roles: ['vendor_admin', 'client_portal', 'subcontractor_portal'],
    description: '365-day facility delivery matrix with FRC and PoD tracking.',
  },
  {
    id: 'periodic-reports',
    label: 'Periodic Reports',
    roles: [
      'vendor_admin',
      'client_portal',
      'subcontractor_portal',
      'water_source_portal',
      'beneficiary_portal',
    ],
    description: 'Monthly, quarterly, and annual rollups projected per portal role.',
  },
  {
    id: 'waybill-log',
    label: 'Waybill & Trip Log',
    roles: [
      'vendor_admin',
      'client_portal',
      'subcontractor_portal',
      'water_source_portal',
      'beneficiary_portal',
    ],
    description: 'Waybill, seal, FRC, turbidity, and receipt sign-off ledger.',
  },
  {
    id: 'year-calendar',
    label: 'Year Calendar',
    roles: [
      'vendor_admin',
      'client_portal',
      'subcontractor_portal',
      'water_source_portal',
      'beneficiary_portal',
    ],
    description: '2026–2028 Yemen Friday–Saturday shaded delivery calendar.',
  },
];

export function isToolAllowedForRole(toolId: OperationalToolId, role: WtsPortalRole): boolean {
  const meta = OPERATIONAL_TOOLS.find((t) => t.id === toolId);
  return Boolean(meta && meta.roles.includes(role));
}

export function getAllowedToolsForRole(role: WtsPortalRole): OperationalToolMeta[] {
  return OPERATIONAL_TOOLS.filter((t) => t.roles.includes(role));
}

/**
 * Produces a firewall-safe workspace slice for legacy operational modules
 * (ExecutiveDashboard & DeliveryMatrix365) so zero cross-party data enters props.
 */
export function projectWorkspaceForScopedTools(
  workspace: TenantWorkspaceData,
  scope: ToolScope,
): TenantWorkspaceData {
  if (scope.role === 'vendor_admin') {
    return workspace;
  }

  if (scope.role === 'client_portal') {
    const cid = scope.clientId || workspace.clients[0]?.clientId;
    const facilities = workspace.facilities.filter((f) => !cid || f.clientId === cid);
    const facIds = new Set(facilities.map((f) => f.id));
    const deliveries: DailyDelivery[] = workspace.deliveries
      .filter((d) => facIds.has(d.facilityId) && (!cid || !d.clientId || d.clientId === cid))
      .map((d) => ({
        id: d.id,
        facilityId: d.facilityId,
        clientId: d.clientId,
        contractId: d.contractId,
        deliveryDate: d.deliveryDate,
        plannedM3: d.plannedM3,
        deliveredM3: d.deliveredM3,
        qtyLiters: d.qtyLiters,
        tripCount: d.tripCount,
        waybillNo: d.waybillNo,
        deliveryNoteRef: d.deliveryNoteRef,
        truckPlate: '',
        driverName: '',
        frcChlorinePpm: d.frcChlorinePpm,
        frcMgL: d.frcMgL,
        tankerClean: d.tankerClean,
        podSigned: d.podSigned,
        status: d.status,
        remarks: d.remarks,
        // Strictly strip subcontractorId, vendorCode, vendorName, truckPlate, driverName
      }));
    return {
      ...workspace,
      clients: workspace.clients.filter((c) => !cid || c.clientId === cid),
      contracts: workspace.contracts.filter((c) => !cid || c.clientId === cid),
      subcontractors: [],
      facilities,
      subcontractorRates: [],
      deliveries,
      clientInvoices: workspace.clientInvoices.filter((i) => !cid || i.clientId === cid),
      subcontractorInvoices: [],
      payments: workspace.payments.filter((p) => p.invoiceType === 'client'),
      bankAccounts: (workspace.bankAccounts ?? []).filter((b) => b.ownerType === 'vendor'),
      fleetTankers: [],
      waterSources: [],
    };
  }

  if (scope.role === 'subcontractor_portal') {
    const sid = scope.subcontractorId || workspace.subcontractors[0]?.subcontractorId;
    const subRates = workspace.subcontractorRates
      .filter((r) => !sid || r.subcontractorId === sid)
      .map((r) => ({
        id: r.id,
        subcontractorId: r.subcontractorId,
        subcontractorName: r.subcontractorName,
        vendorCode: r.vendorCode,
        vendorName: r.vendorName,
        facilityId: r.facilityId,
        costRateUsd: r.costRateUsd,
        rateType: r.rateType,
        waterCostM3: r.waterCostM3,
        asphaltKmRate: r.asphaltKmRate,
        nonAsphaltKmRate: r.nonAsphaltKmRate,
        pumpyKmRate: r.pumpyKmRate,
        // Strictly strip clientId and contractId
      }));
    const allowedFacIds = new Set(subRates.map((r) => r.facilityId));
    const deliveries: DailyDelivery[] = workspace.deliveries
      .filter((d) => (!sid || d.subcontractorId === sid) || allowedFacIds.has(d.facilityId))
      .filter((d) => !sid || !d.subcontractorId || d.subcontractorId === sid)
      .map((d) => ({
        id: d.id,
        facilityId: d.facilityId,
        subcontractorId: d.subcontractorId,
        vendorCode: d.vendorCode,
        vendorName: d.vendorName,
        truckPlate: d.truckPlate,
        driverName: d.driverName,
        deliveryDate: d.deliveryDate,
        plannedM3: d.plannedM3,
        deliveredM3: d.deliveredM3,
        qtyLiters: d.qtyLiters,
        tripCount: d.tripCount,
        waybillNo: '',
        frcChlorinePpm: d.frcChlorinePpm,
        frcMgL: d.frcMgL,
        tankerClean: d.tankerClean,
        podSigned: d.podSigned,
        status: d.status,
        remarks: d.remarks,
        // Strictly strip clientId, contractId, waybillNo (client ref)
      }));
    const activeFacIds = new Set([
      ...allowedFacIds,
      ...deliveries.map((d) => d.facilityId),
    ]);
    const anonymizedFacilities: HealthFacility[] = workspace.facilities
      .filter((f) => activeFacIds.has(f.id))
      .map((f) => ({
        id: f.id,
        name: `Drop Zone SITE-${f.id}`,
        hubFo: f.hubFo,
        destination: f.district ?? f.governorate ?? 'Assigned Sector',
        governorate: f.governorate,
        district: f.district,
        ltaRateId: 0,
        monthlyLiters: f.monthlyLiters,
        durationMonths: f.durationMonths,
        kmAsphalt: f.kmAsphalt,
        kmNonAsphalt: f.kmNonAsphalt,
        kmPumpy: f.kmPumpy,
        isActive: f.isActive,
        // Strictly strip clientId, contractId, clientUnitRateUsd, budgetCapUsd
      }));
    return {
      ...workspace,
      clients: [],
      contracts: [],
      subcontractors: workspace.subcontractors.filter((s) => !sid || s.subcontractorId === sid),
      facilities: anonymizedFacilities,
      subcontractorRates: subRates,
      deliveries,
      clientInvoices: [],
      subcontractorInvoices: workspace.subcontractorInvoices
        .filter((i) => !sid || i.subcontractorId === sid)
        .map((i) => ({
          ...i,
          clientId: undefined as string | undefined,
          contractId: undefined as string | undefined,
        })),
      payments: workspace.payments.filter((p) => p.invoiceType === 'subcontractor'),
      bankAccounts: (workspace.bankAccounts ?? []).filter(
        (b) => b.ownerType === 'subcontractor' && (!sid || b.ownerId === sid),
      ),
    };
  }

  // water_source_portal & beneficiary_portal: strip all commercial tables
  return {
    ...workspace,
    clients: [],
    contracts: [],
    subcontractors: [],
    facilities:
      scope.role === 'beneficiary_portal'
        ? workspace.facilities.filter((f) => f.id === scope.beneficiaryId)
        : [],
    subcontractorRates: [],
    deliveries: [],
    clientInvoices: [],
    subcontractorInvoices: [],
    payments: [],
    bankAccounts: [],
    settlementLedger: [],
  };
}

// ---------------------------------------------------------------------------
// 4. Waybill & Trip Log (Unified, Zero-Knowledge Projected)
// ---------------------------------------------------------------------------

export interface WaybillLogRow {
  rowId: string;
  recordKind: 'trip' | 'delivery';
  date: string; // YYYY-MM-DD
  waybillRef: string;
  clientWaybillRef?: string;
  subJobRef?: string;
  clientCode?: string;
  siteLabel: string;
  carrierLabel?: string;
  subcontractorCode?: string;
  sourceCode?: string;
  plateNo?: string;
  driverName?: string;
  volumeLoadedL?: number;
  volumeReceivedL: number;
  deliveredM3: number;
  frcMgL?: number;
  frcInSpec?: boolean;
  turbidityNtu?: number;
  turbidityOk?: boolean;
  topHatchSealId?: string;
  dischargeValveSealId?: string;
  sealsIntact?: boolean;
  podSigned: boolean;
  beneficiaryStatus?: DispatchTrip['beneficiaryStatus'];
  status: string;
  remarks?: string;
}

function tripDateIso(trip: DispatchTrip): string {
  const candidate =
    trip.beneficiaryConfirmedAt || trip.arrivedAt || trip.departedAt || trip.createdAt || '';
  if (/^\d{4}-\d{2}-\d{2}/.test(candidate)) {
    return candidate.slice(0, 10);
  }
  return '2026-03-01';
}

export function buildWaybillTripLog(
  workspace: TenantWorkspaceData,
  scope: ToolScope,
): WaybillLogRow[] {
  const facMap = new Map(workspace.facilities.map((f) => [f.id, f]));
  const clientMap = new Map(workspace.clients.map((c) => [c.clientId, c]));
  const subMap = new Map(workspace.subcontractors.map((s) => [s.subcontractorId, s]));
  const srcMap = new Map((workspace.waterSources ?? []).map((s) => [s.id, s]));
  const tankerMap = new Map((workspace.fleetTankers ?? []).map((k) => [k.id, k]));

  const rows: WaybillLogRow[] = [];
  const trips = workspace.dispatchTrips ?? [];

  for (const trip of trips) {
    const fac = facMap.get(trip.beneficiaryId);
    const src = srcMap.get(trip.sourceId);
    const tanker = tankerMap.get(trip.tankerId);
    const cl = clientMap.get(trip.clientId);
    const sub = subMap.get(trip.subcontractorId);
    const date = tripDateIso(trip);

    if (scope.role === 'vendor_admin') {
      const volL = trip.volumeReceivedL ?? trip.volumeLoadedL ?? 0;
      const frc = trip.deliveryFrcMgL ?? trip.sourceFrcMgL;
      const turb = trip.deliveryTurbidityNtu ?? trip.sourceTurbidityNtu;
      rows.push({
        rowId: `trip-${trip.id}`,
        recordKind: 'trip',
        date,
        waybillRef: trip.waybillNo,
        clientWaybillRef: trip.clientWaybillRef,
        subJobRef: trip.subJobRef,
        clientCode: cl?.clientCode,
        siteLabel: fac?.name ?? `Facility #${trip.beneficiaryId}`,
        subcontractorCode: sub?.vendorCode,
        sourceCode: src?.code ?? trip.sourceId,
        plateNo: tanker?.plateNo,
        driverName: trip.driverName,
        volumeLoadedL: trip.volumeLoadedL,
        volumeReceivedL: volL,
        deliveredM3: roundMoney(volL / 1000),
        frcMgL: frc,
        frcInSpec:
          frc !== undefined
            ? isFrcWithinClientSpec({ frcMgL: frc, frcChlorinePpm: frc }, cl).compliant
            : undefined,
        turbidityNtu: turb,
        turbidityOk: turb !== undefined ? turb < TURBIDITY_MAX_NTU : undefined,
        topHatchSealId: trip.topHatchSealId,
        dischargeValveSealId: trip.dischargeValveSealId,
        sealsIntact: trip.sealsIntact,
        podSigned: trip.beneficiaryStatus === 'confirmed',
        beneficiaryStatus: trip.beneficiaryStatus,
        status: trip.status,
        remarks: trip.beneficiaryNotes,
      });
    } else if (scope.role === 'client_portal') {
      if (scope.clientId && trip.clientId !== scope.clientId) continue;
      const dto = projectTripForClient(trip, fac);
      const volL = dto.volumeReceivedL ?? dto.volumeLoadedL ?? 0;
      rows.push({
        rowId: `trip-${dto.id}`,
        recordKind: 'trip',
        date,
        waybillRef: dto.clientWaybillRef ?? `CWB-${dto.id}`,
        clientWaybillRef: dto.clientWaybillRef,
        clientCode: cl?.clientCode,
        siteLabel: dto.beneficiaryName,
        carrierLabel: dto.carrierLabel,
        volumeLoadedL: dto.volumeLoadedL,
        volumeReceivedL: volL,
        deliveredM3: roundMoney(volL / 1000),
        frcMgL: dto.deliveryFrcMgL,
        frcInSpec:
          dto.deliveryFrcMgL !== undefined
            ? dto.deliveryFrcMgL >= FRC_MIN_MG_L && dto.deliveryFrcMgL <= FRC_MAX_MG_L
            : undefined,
        turbidityNtu: dto.deliveryTurbidityNtu,
        turbidityOk:
          dto.deliveryTurbidityNtu !== undefined
            ? dto.deliveryTurbidityNtu < TURBIDITY_MAX_NTU
            : undefined,
        sealsIntact: dto.sealsIntact,
        podSigned: dto.beneficiaryStatus === 'confirmed',
        beneficiaryStatus: dto.beneficiaryStatus,
        status: dto.status,
        remarks: dto.beneficiaryNotes,
      });
    } else if (scope.role === 'subcontractor_portal') {
      if (scope.subcontractorId && trip.subcontractorId !== scope.subcontractorId) continue;
      const dto = projectTripForSubcontractor(trip, src, tanker, fac);
      const volL = dto.volumeReceivedL ?? dto.volumeLoadedL ?? 0;
      rows.push({
        rowId: `trip-${dto.id}`,
        recordKind: 'trip',
        date,
        waybillRef: dto.subJobRef ?? `JOB-${dto.id}`,
        subJobRef: dto.subJobRef,
        siteLabel: `${dto.dropPointCode} (${dto.dropDistrict})`,
        sourceCode: dto.sourceCode,
        plateNo: dto.plateNo,
        driverName: dto.driverName,
        volumeLoadedL: dto.volumeLoadedL,
        volumeReceivedL: volL,
        deliveredM3: roundMoney(volL / 1000),
        frcMgL: dto.sourceFrcMgL,
        frcInSpec:
          dto.sourceFrcMgL !== undefined
            ? dto.sourceFrcMgL >= FRC_MIN_MG_L && dto.sourceFrcMgL <= FRC_MAX_MG_L
            : undefined,
        turbidityNtu: dto.sourceTurbidityNtu,
        turbidityOk:
          dto.sourceTurbidityNtu !== undefined
            ? dto.sourceTurbidityNtu < TURBIDITY_MAX_NTU
            : undefined,
        topHatchSealId: dto.topHatchSealId,
        dischargeValveSealId: dto.dischargeValveSealId,
        sealsIntact: dto.sealsIntact,
        podSigned: dto.status === 'confirmed',
        status: dto.status,
      });
    } else if (scope.role === 'water_source_portal') {
      if (scope.sourceId && trip.sourceId !== scope.sourceId) continue;
      const dto = projectTripForSource(trip, src);
      const volL = dto.volumeLoadedL ?? 0;
      rows.push({
        rowId: `trip-${dto.id}`,
        recordKind: 'trip',
        date,
        waybillRef: dto.subJobRef ?? `FILL-${dto.id}`,
        subJobRef: dto.subJobRef,
        siteLabel: `Filling Bay · ${dto.sourceCode}`,
        sourceCode: dto.sourceCode,
        volumeLoadedL: dto.volumeLoadedL,
        volumeReceivedL: volL,
        deliveredM3: roundMoney(volL / 1000),
        frcMgL: dto.sourceFrcMgL,
        frcInSpec:
          dto.sourceFrcMgL !== undefined
            ? dto.sourceFrcMgL >= FRC_MIN_MG_L && dto.sourceFrcMgL <= FRC_MAX_MG_L
            : undefined,
        turbidityNtu: dto.sourceTurbidityNtu,
        turbidityOk:
          dto.sourceTurbidityNtu !== undefined
            ? dto.sourceTurbidityNtu < TURBIDITY_MAX_NTU
            : undefined,
        topHatchSealId: dto.topHatchSealId,
        dischargeValveSealId: dto.dischargeValveSealId,
        podSigned: dto.status === 'confirmed',
        status: dto.status,
      });
    } else if (scope.role === 'beneficiary_portal') {
      if (scope.beneficiaryId && trip.beneficiaryId !== scope.beneficiaryId) continue;
      const dto = projectTripForBeneficiary(trip, fac);
      const volL = dto.volumeReceivedL ?? 0;
      rows.push({
        rowId: `trip-${dto.id}`,
        recordKind: 'trip',
        date,
        waybillRef: dto.clientWaybillRef ?? `RCPT-${dto.id}`,
        clientWaybillRef: dto.clientWaybillRef,
        siteLabel: dto.beneficiaryName,
        carrierLabel: dto.carrierLabel,
        volumeReceivedL: volL,
        deliveredM3: roundMoney(volL / 1000),
        frcMgL: dto.deliveryFrcMgL,
        frcInSpec:
          dto.deliveryFrcMgL !== undefined
            ? dto.deliveryFrcMgL >= FRC_MIN_MG_L && dto.deliveryFrcMgL <= FRC_MAX_MG_L
            : undefined,
        turbidityNtu: dto.deliveryTurbidityNtu,
        turbidityOk:
          dto.deliveryTurbidityNtu !== undefined
            ? dto.deliveryTurbidityNtu < TURBIDITY_MAX_NTU
            : undefined,
        topHatchSealId: dto.topHatchSealId,
        dischargeValveSealId: dto.dischargeValveSealId,
        sealsIntact: dto.sealsIntact,
        podSigned: dto.beneficiaryStatus === 'confirmed',
        beneficiaryStatus: dto.beneficiaryStatus,
        status: dto.status,
        remarks: dto.beneficiaryNotes,
      });
    }
  }

  // Append DailyDelivery matrix entries for roles with delivery matrix visibility
  if (
    scope.role === 'vendor_admin' ||
    scope.role === 'client_portal' ||
    scope.role === 'subcontractor_portal'
  ) {
    for (const del of workspace.deliveries) {
      if (del.deletedAt) continue;
      const fac = facMap.get(del.facilityId);
      const cl = clientMap.get(del.clientId ?? fac?.clientId ?? '');
      const sub = subMap.get(del.subcontractorId ?? '');
      if (scope.role === 'client_portal' && scope.clientId) {
        if ((del.clientId ?? fac?.clientId) !== scope.clientId) continue;
      }
      if (scope.role === 'subcontractor_portal' && scope.subcontractorId) {
        if (del.subcontractorId !== scope.subcontractorId) continue;
      }
      const volL = del.qtyLiters;
      const frcVal = del.frcChlorinePpm ?? del.frcMgL ?? undefined;

      if (scope.role === 'vendor_admin') {
        rows.push({
          rowId: `del-${del.id}`,
          recordKind: 'delivery',
          date: del.deliveryDate,
          waybillRef: del.waybillNo || `DL-${del.id}`,
          clientWaybillRef: del.waybillNo,
          clientCode: cl?.clientCode,
          siteLabel: fac?.name ?? `Facility #${del.facilityId}`,
          subcontractorCode: sub?.vendorCode,
          plateNo: del.truckPlate,
          volumeReceivedL: volL,
          deliveredM3: roundMoney(del.deliveredM3 ?? volL / 1000),
          frcMgL: frcVal,
          frcInSpec:
            frcVal !== undefined
              ? isFrcWithinClientSpec({ frcMgL: frcVal, frcChlorinePpm: frcVal }, cl).compliant
              : undefined,
          podSigned: Boolean(del.podSigned),
          status: del.status.toLowerCase(),
          remarks: del.remarks,
        });
      } else if (scope.role === 'client_portal') {
        rows.push({
          rowId: `del-${del.id}`,
          recordKind: 'delivery',
          date: del.deliveryDate,
          waybillRef: del.waybillNo || `CWB-DL-${del.id}`,
          clientWaybillRef: del.waybillNo,
          clientCode: cl?.clientCode,
          siteLabel: fac?.name ?? `Facility #${del.facilityId}`,
          carrierLabel: 'Vendor Fleet',
          volumeReceivedL: volL,
          deliveredM3: roundMoney(del.deliveredM3 ?? volL / 1000),
          frcMgL: frcVal,
          frcInSpec:
            frcVal !== undefined
              ? isFrcWithinClientSpec({ frcMgL: frcVal, frcChlorinePpm: frcVal }, cl).compliant
              : undefined,
          podSigned: Boolean(del.podSigned),
          status: del.status.toLowerCase(),
          remarks: del.remarks,
        });
      } else if (scope.role === 'subcontractor_portal') {
        rows.push({
          rowId: `del-${del.id}`,
          recordKind: 'delivery',
          date: del.deliveryDate,
          waybillRef: `JOB-DL-${del.id}`,
          subJobRef: `JOB-DL-${del.id}`,
          siteLabel: `SITE-${del.facilityId}`,
          plateNo: del.truckPlate,
          volumeReceivedL: volL,
          deliveredM3: roundMoney(del.deliveredM3 ?? volL / 1000),
          frcMgL: frcVal,
          frcInSpec:
            frcVal !== undefined
              ? frcVal >= FRC_MIN_MG_L && frcVal <= FRC_MAX_MG_L
              : undefined,
          podSigned: Boolean(del.podSigned),
          status: del.status.toLowerCase(),
        });
      }
    }
  }

  return rows.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
}

// ---------------------------------------------------------------------------
// 5. Periodic Reports (Monthly / Quarterly / Annual, Firewall-Safe)
// ---------------------------------------------------------------------------

export type ReportGranularity = 'monthly' | 'quarterly' | 'annual';

export interface PeriodicReportRow {
  periodKey: string;
  label: string;
  tripCount: number;
  deliveredM3: number;
  verifiedM3: number;
  podSignedCount: number;
  podCompliancePct: number;
  frcMeasuredCount: number;
  frcPassCount: number;
  frcCompliancePct: number;
  clientRevenueUsd?: number;
  subcontractorCostUsd?: number;
  grossMarginUsd?: number;
  marginPct?: number;
}

const MONTH_LABELS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
];

export function buildPeriodicReport(
  workspace: TenantWorkspaceData,
  scope: ToolScope,
  granularity: ReportGranularity,
  year: number,
): PeriodicReportRow[] {
  const waybills = buildWaybillTripLog(workspace, scope);
  const buckets = new Map<string, { label: string; rows: WaybillLogRow[] }>();

  const ensureBucket = (key: string, label: string) => {
    if (!buckets.has(key)) buckets.set(key, { label, rows: [] });
    return buckets.get(key)!;
  };

  if (granularity === 'monthly') {
    for (let m = 0; m < 12; m++) {
      ensureBucket(
        `${year}-${String(m + 1).padStart(2, '0')}`,
        `${MONTH_LABELS[m]} ${year}`,
      );
    }
  } else if (granularity === 'quarterly') {
    for (let q = 1; q <= 4; q++) {
      ensureBucket(`${year}-Q${q}`, `Q${q} ${year}`);
    }
  } else {
    ensureBucket(String(year), `FY ${year}`);
  }

  for (const row of waybills) {
    const rowYear = Number(row.date.slice(0, 4));
    if (rowYear !== year) continue;
    const monthNum = Number(row.date.slice(5, 7));
    if (granularity === 'monthly') {
      const key = `${year}-${String(monthNum).padStart(2, '0')}`;
      ensureBucket(key, `${MONTH_LABELS[Math.max(0, monthNum - 1)]} ${year}`).rows.push(row);
    } else if (granularity === 'quarterly') {
      const q = Math.ceil(monthNum / 3);
      ensureBucket(`${year}-Q${q}`, `Q${q} ${year}`).rows.push(row);
    } else {
      ensureBucket(String(year), `FY ${year}`).rows.push(row);
    }
  }

  // Build financial lookup strictly for roles allowed to see financials
  const matchPeriod = (isoDate: string, key: string): boolean => {
    if (!isoDate.startsWith(String(year))) return false;
    if (granularity === 'annual') return true;
    const m = Number(isoDate.slice(5, 7));
    if (granularity === 'monthly') {
      return `${year}-${String(m).padStart(2, '0')}` === key;
    }
    return `${year}-Q${Math.ceil(m / 3)}` === key;
  };

  const allowClientRev = scope.role === 'vendor_admin' || scope.role === 'client_portal';
  const allowSubCost = scope.role === 'vendor_admin' || scope.role === 'subcontractor_portal';
  const allowMargin = scope.role === 'vendor_admin';

  const result: PeriodicReportRow[] = [];
  for (const [periodKey, bucket] of buckets.entries()) {
    const tripCount = bucket.rows.length;
    const deliveredM3 = roundMoney(bucket.rows.reduce((s, r) => s + r.deliveredM3, 0));
    const verifiedM3 = roundMoney(
      bucket.rows
        .filter((r) => r.status === 'verified' || r.status === 'confirmed')
        .reduce((s, r) => s + r.deliveredM3, 0),
    );
    const podSignedCount = bucket.rows.filter((r) => r.podSigned).length;
    const frcRows = bucket.rows.filter((r) => r.frcMgL !== undefined);
    const frcPassCount = frcRows.filter((r) => r.frcInSpec).length;

    const reportRow: PeriodicReportRow = {
      periodKey,
      label: bucket.label,
      tripCount,
      deliveredM3,
      verifiedM3,
      podSignedCount,
      podCompliancePct: tripCount > 0 ? roundMoney((podSignedCount / tripCount) * 100) : 0,
      frcMeasuredCount: frcRows.length,
      frcPassCount,
      frcCompliancePct: frcRows.length > 0 ? roundMoney((frcPassCount / frcRows.length) * 100) : 0,
    };

    if (allowClientRev) {
      const clientInvoices = workspace.clientInvoices.filter(
        (inv) =>
          (scope.role === 'vendor_admin' || !scope.clientId || inv.clientId === scope.clientId) &&
          matchPeriod(inv.periodStart || inv.dueDate, periodKey),
      );
      reportRow.clientRevenueUsd = roundMoney(
        clientInvoices.reduce((s, i) => s + i.totalUsd, 0),
      );
    }
    if (allowSubCost) {
      const subInvoices = workspace.subcontractorInvoices.filter(
        (inv) =>
          (scope.role === 'vendor_admin' ||
            !scope.subcontractorId ||
            inv.subcontractorId === scope.subcontractorId) &&
          matchPeriod(inv.periodStart || inv.dueDate, periodKey),
      );
      reportRow.subcontractorCostUsd = roundMoney(
        subInvoices.reduce((s, i) => s + (i.netPayableUsd ?? i.totalUsd), 0),
      );
    }
    if (allowMargin) {
      const rev = reportRow.clientRevenueUsd ?? 0;
      const cost = reportRow.subcontractorCostUsd ?? 0;
      reportRow.grossMarginUsd = roundMoney(rev - cost);
      reportRow.marginPct = rev > 0 ? roundMoney(((rev - cost) / rev) * 100) : 0;
    }

    result.push(reportRow);
  }

  return result;
}

// ---------------------------------------------------------------------------
// 6. 2026–2028 Yemen Friday–Saturday Shaded Year Calendar
// ---------------------------------------------------------------------------

export const SUPPORTED_CALENDAR_YEARS = [2026, 2027, 2028] as const;
export type SupportedCalendarYear = (typeof SUPPORTED_CALENDAR_YEARS)[number];

export interface YemenCalendarDayCell {
  isoDate: string;
  dayOfMonth: number;
  dayOfWeek: number; // 0=Sun..6=Sat
  weekdayShort: string;
  isoWeek: number;
  isYemenWeekend: boolean; // Friday (5) or Saturday (6)
  holidayLabel?: string;
  tripCount: number;
  deliveredM3: number;
  hasFrcAlert: boolean;
  hasUnsignedPod: boolean;
  entries: WaybillLogRow[];
}

export interface YemenCalendarMonth {
  monthIndex: number; // 0..11
  monthName: string;
  year: SupportedCalendarYear;
  leadingEmptySlots: number; // Sun-first grid (Yemen workweek starts Sunday!)
  weekendDaysCount: number;
  workDaysCount: number;
  totalTrips: number;
  totalM3: number;
  days: YemenCalendarDayCell[];
}

const WEEKDAY_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const FULL_MONTH_NAMES = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];

const YEMEN_FIXED_OBSERVANCES: Record<string, string> = {
  '05-01': 'Labour Day',
  '05-22': 'Unity Day',
  '09-26': 'Revolution Day (Sep 26)',
  '10-14': 'Liberation Day (Oct 14)',
  '11-30': 'Independence Day',
};

export function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

export function buildYemenYearCalendar(
  year: SupportedCalendarYear,
  workspace: TenantWorkspaceData,
  scope: ToolScope,
): {
  year: SupportedCalendarYear;
  totalDays: number;
  totalWeekends: number;
  totalWorkDays: number;
  totalTrips: number;
  totalM3: number;
  months: YemenCalendarMonth[];
} {
  const waybills = buildWaybillTripLog(workspace, scope).filter((w) =>
    w.date.startsWith(`${year}-`),
  );
  const byDate = new Map<string, WaybillLogRow[]>();
  for (const row of waybills) {
    const list = byDate.get(row.date) ?? [];
    list.push(row);
    byDate.set(row.date, list);
  }

  let totalDays = 0;
  let totalWeekends = 0;
  let totalTrips = 0;
  let totalM3 = 0;
  const months: YemenCalendarMonth[] = [];

  for (let m = 0; m < 12; m++) {
    const daysInMonth = new Date(Date.UTC(year, m + 1, 0)).getUTCDate();
    const firstDow = new Date(Date.UTC(year, m, 1)).getUTCDay(); // 0=Sun (start of Yemen week)
    const days: YemenCalendarDayCell[] = [];
    let weekendDaysCount = 0;
    let monthTrips = 0;
    let monthM3 = 0;

    for (let d = 1; d <= daysInMonth; d++) {
      const dt = new Date(Date.UTC(year, m, d));
      const dow = dt.getUTCDay();
      const mm = String(m + 1).padStart(2, '0');
      const dd = String(d).padStart(2, '0');
      const isoDate = `${year}-${mm}-${dd}`;
      const isYemenWeekend = dow === 5 || dow === 6; // Friday or Saturday
      const entries = byDate.get(isoDate) ?? [];
      const dayM3 = roundMoney(entries.reduce((s, r) => s + r.deliveredM3, 0));

      if (isYemenWeekend) weekendDaysCount++;
      monthTrips += entries.length;
      monthM3 = roundMoney(monthM3 + dayM3);

      days.push({
        isoDate,
        dayOfMonth: d,
        dayOfWeek: dow,
        weekdayShort: WEEKDAY_SHORT[dow],
        isoWeek: getIsoWeekNumber(dt),
        isYemenWeekend,
        holidayLabel: YEMEN_FIXED_OBSERVANCES[`${mm}-${dd}`],
        tripCount: entries.length,
        deliveredM3: dayM3,
        hasFrcAlert: entries.some((r) => r.frcInSpec === false),
        hasUnsignedPod: entries.some((r) => !r.podSigned),
        entries,
      });
    }

    totalDays += daysInMonth;
    totalWeekends += weekendDaysCount;
    totalTrips += monthTrips;
    totalM3 = roundMoney(totalM3 + monthM3);

    months.push({
      monthIndex: m,
      monthName: FULL_MONTH_NAMES[m],
      year,
      leadingEmptySlots: firstDow,
      weekendDaysCount,
      workDaysCount: daysInMonth - weekendDaysCount,
      totalTrips: monthTrips,
      totalM3: monthM3,
      days,
    });
  }

  return {
    year,
    totalDays,
    totalWeekends,
    totalWorkDays: totalDays - totalWeekends,
    totalTrips,
    totalM3,
    months,
  };
}
