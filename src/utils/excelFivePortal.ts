import {
  MonthlyPlan,
  MonthlyPlanStatus,
  TenantWorkspaceData,
  WaterQualityTest,
  WaterQualityTestType,
  WtsPortalRole,
} from '../types/erp';
import {
  SheetPayload,
  WorkbookValidationRowError,
  normalizeHeaderKey,
  parseWorksheetXmlRows,
  readZipEntries,
  serializeWorkbookToXlsxBytes,
} from './excelWorkbook';
import {
  checkWaterQualityTestBounds,
  projectQualityTestForRole,
  projectSettlementForRole,
} from './wtsFivePortal';

export type FivePortalExcelDataset =
  | 'monthly_plans'
  | 'water_quality_tests'
  | 'settlement_ledger';

export interface FivePortalExcelScope {
  role: WtsPortalRole;
  clientId?: string;
  subcontractorId?: string;
  sourceId?: string;
  beneficiaryId?: number;
}

export interface FivePortalExportResult {
  dataset: FivePortalExcelDataset;
  filename: string;
  sheetNames: string[];
  headers: string[];
  rowCount: number;
  bytes: Uint8Array;
}

export function getAllowedDatasetsForRole(role: WtsPortalRole): FivePortalExcelDataset[] {
  if (role === 'vendor_admin') {
    return ['monthly_plans', 'water_quality_tests', 'settlement_ledger'];
  }
  if (role === 'client_portal') {
    return ['monthly_plans', 'water_quality_tests', 'settlement_ledger'];
  }
  if (role === 'subcontractor_portal') {
    return ['settlement_ledger'];
  }
  if (role === 'water_source_portal') {
    return ['water_quality_tests'];
  }
  if (role === 'beneficiary_portal') {
    return ['monthly_plans'];
  }
  return [];
}

/**
 * Exports a role-scoped, firewall-redacted .xlsx workbook for 5-portal datasets.
 * Guaranteed zero cross-party leakage of counterparty IDs, costs, or margins.
 */
export function buildFivePortalDatasetXlsx(
  workspace: TenantWorkspaceData,
  dataset: FivePortalExcelDataset,
  scope: FivePortalExcelScope,
): FivePortalExportResult {
  const allowed = getAllowedDatasetsForRole(scope.role);
  if (!allowed.includes(dataset)) {
    throw new Error(
      `HTTP 403 Forbidden: Role '${scope.role}' cannot export dataset '${dataset}'.`,
    );
  }

  const slug = (workspace.info.slug ?? 'tenant').replace(/[^a-zA-Z0-9_-]/g, '_');
  let headers: string[] = [];
  let rows: Array<Array<string | number>> = [];
  let sheetTitle: string = dataset;

  if (dataset === 'monthly_plans') {
    sheetTitle = 'Monthly Plans';
    const rawPlans = workspace.monthlyPlans ?? [];
    const scopedPlans =
      scope.role === 'vendor_admin'
        ? rawPlans
        : scope.role === 'client_portal'
          ? rawPlans.filter((p) => p.clientId === scope.clientId)
          : scope.role === 'beneficiary_portal'
            ? rawPlans.filter((p) => p.beneficiaryId === scope.beneficiaryId)
            : [];

    if (scope.role === 'vendor_admin') {
      headers = [
        'plan_id',
        'month_yyyy_mm',
        'client_id',
        'contract_id',
        'beneficiary_id',
        'beneficiary_name',
        'target_liters',
        'approved_source_id',
        'assigned_subcontractor_id',
        'status',
      ];
      rows = scopedPlans.map((p) => {
        const fac = workspace.facilities.find((f) => f.id === p.beneficiaryId);
        return [
          p.id,
          p.monthYyyyMm,
          p.clientId,
          p.contractId,
          p.beneficiaryId,
          fac?.name ?? `Facility #${p.beneficiaryId}`,
          p.targetLiters,
          p.approvedSourceId ?? '',
          p.assignedSubcontractorId ?? '',
          p.status,
        ];
      });
    } else if (scope.role === 'client_portal') {
      // Zero-knowledge: NO assigned_subcontractor_id or source owner details
      headers = [
        'plan_id',
        'month_yyyy_mm',
        'contract_id',
        'beneficiary_id',
        'beneficiary_name',
        'target_liters',
        'approved_source_code',
        'status',
      ];
      rows = scopedPlans.map((p) => {
        const fac = workspace.facilities.find((f) => f.id === p.beneficiaryId);
        const src = (workspace.waterSources ?? []).find((s) => s.id === p.approvedSourceId);
        return [
          p.id,
          p.monthYyyyMm,
          p.contractId,
          p.beneficiaryId,
          fac?.name ?? `Facility #${p.beneficiaryId}`,
          p.targetLiters,
          src?.code ?? '',
          p.status,
        ];
      });
    } else {
      // Beneficiary: strictly own site, NO client_id, NO contract_id, NO subcontractor_id
      headers = [
        'month_yyyy_mm',
        'beneficiary_name',
        'target_liters',
        'status',
      ];
      rows = scopedPlans.map((p) => {
        const fac = workspace.facilities.find((f) => f.id === p.beneficiaryId);
        return [
          p.monthYyyyMm,
          fac?.name ?? `Facility #${p.beneficiaryId}`,
          p.targetLiters,
          p.status,
        ];
      });
    }
  } else if (dataset === 'water_quality_tests') {
    sheetTitle = 'Water Quality Tests';
    const rawTests = workspace.waterQualityTests ?? [];
    const scopedTests =
      scope.role === 'vendor_admin'
        ? rawTests
        : scope.role === 'client_portal'
          ? rawTests.filter((t) => t.clientId === scope.clientId)
          : scope.role === 'water_source_portal'
            ? rawTests.filter((t) => t.sourceId === scope.sourceId)
            : [];

    const projected = scopedTests.map((t) => projectQualityTestForRole(t, scope.role));
    if (scope.role === 'vendor_admin') {
      headers = [
        'test_id',
        'source_id',
        'client_id',
        'contract_id',
        'test_type',
        'ph',
        'turbidity_ntu',
        'frc_mg_l',
        'tds',
        'fecal_coliform_cfu',
        'lab_name',
        'certificate_ref',
        'client_approval_status',
        'expires_at',
      ];
      rows = projected.map((t) => [
        t.id ?? '',
        t.sourceId ?? '',
        t.clientId ?? '',
        t.contractId ?? '',
        t.testType ?? 'periodic',
        t.ph ?? '',
        t.turbidityNtu ?? '',
        t.frcMgL ?? '',
        t.tds ?? '',
        t.fecalColiformCfu ?? '',
        t.labName ?? '',
        t.certificateRef ?? '',
        t.clientApprovalStatus ?? 'pending',
        t.expiresAt ?? '',
      ]);
    } else if (scope.role === 'client_portal') {
      // Zero-knowledge: NO submitted_by_vendor_id, source owner, or cost
      headers = [
        'test_id',
        'source_code',
        'contract_id',
        'test_type',
        'ph',
        'turbidity_ntu',
        'frc_mg_l',
        'tds',
        'fecal_coliform_cfu',
        'lab_name',
        'certificate_ref',
        'client_approval_status',
        'expires_at',
      ];
      rows = projected.map((t) => {
        const src = (workspace.waterSources ?? []).find((s) => s.id === t.sourceId);
        return [
          t.id ?? '',
          src?.code ?? '',
          t.contractId ?? '',
          t.testType ?? 'periodic',
          t.ph ?? '',
          t.turbidityNtu ?? '',
          t.frcMgL ?? '',
          t.tds ?? '',
          t.fecalColiformCfu ?? '',
          t.labName ?? '',
          t.certificateRef ?? '',
          t.clientApprovalStatus ?? 'pending',
          t.expiresAt ?? '',
        ];
      });
    } else {
      // Water source: NO client_id, NO contract_id
      headers = [
        'test_id',
        'source_id',
        'test_type',
        'ph',
        'turbidity_ntu',
        'frc_mg_l',
        'tds',
        'fecal_coliform_cfu',
        'lab_name',
        'certificate_ref',
        'approval_status',
        'expires_at',
      ];
      rows = projected.map((t) => [
        t.id ?? '',
        t.sourceId ?? '',
        t.testType ?? 'periodic',
        t.ph ?? '',
        t.turbidityNtu ?? '',
        t.frcMgL ?? '',
        t.tds ?? '',
        t.fecalColiformCfu ?? '',
        t.labName ?? '',
        t.certificateRef ?? '',
        t.clientApprovalStatus ?? 'pending',
        t.expiresAt ?? '',
      ]);
    }
  } else {
    sheetTitle = 'Settlement Ledger';
    const rawLedger = workspace.settlementLedger ?? [];
    const scopedLedger =
      scope.role === 'vendor_admin'
        ? rawLedger
        : scope.role === 'client_portal'
          ? rawLedger.filter((s) => s.clientId === scope.clientId)
          : scope.role === 'subcontractor_portal'
            ? rawLedger.filter((s) => s.subcontractorId === scope.subcontractorId)
            : [];

    const projected = scopedLedger.map((s) => projectSettlementForRole(s, scope.role));
    if (scope.role === 'vendor_admin') {
      headers = [
        'reference_no',
        'client_id',
        'subcontractor_id',
        'client_amount_usd',
        'subcontractor_amount_usd',
        'gross_margin_usd',
        'client_invoice_green_light',
        'subcontractor_payout_status',
      ];
      rows = projected.map((s) => [
        s.referenceNo ?? s.id ?? '',
        s.clientId ?? '',
        s.subcontractorId ?? '',
        s.clientAmountUsd ?? 0,
        s.subcontractorAmountUsd ?? 0,
        s.grossMarginUsd ?? 0,
        s.clientInvoiceGreenLight ?? 'locked',
        s.subcontractorPayoutStatus ?? 'pending_proof',
      ]);
    } else if (scope.role === 'client_portal') {
      // Zero-knowledge: strictly AR only — NO subcontractor_id, subcontractor_amount_usd, or gross_margin_usd
      headers = [
        'reference_no',
        'client_invoice_id',
        'client_amount_usd',
        'client_invoice_green_light',
      ];
      rows = projected.map((s) => [
        s.referenceNo ?? s.id ?? '',
        s.clientInvoiceId ?? '',
        s.clientAmountUsd ?? 0,
        s.clientInvoiceGreenLight ?? 'locked',
      ]);
    } else {
      // Subcontractor: strictly AP only — NO client_id, client_amount_usd, or gross_margin_usd
      headers = [
        'reference_no',
        'subcontractor_invoice_id',
        'subcontractor_amount_usd',
        'subcontractor_payout_status',
      ];
      rows = projected.map((s) => [
        s.referenceNo ?? s.id ?? '',
        s.subcontractorInvoiceId ?? '',
        s.subcontractorAmountUsd ?? 0,
        s.subcontractorPayoutStatus ?? 'pending_proof',
      ]);
    }
  }

  const sheet: SheetPayload = {
    title: sheetTitle,
    rows: [headers, ...rows],
  };
  const bytes = serializeWorkbookToXlsxBytes([sheet]);
  return {
    dataset,
    filename: `${slug}_${dataset}_${scope.role}.xlsx`,
    sheetNames: [sheetTitle],
    headers,
    rowCount: rows.length,
    bytes,
  };
}

export async function parseFivePortalDatasetXlsx<T>(params: {
  bytes: Uint8Array;
  dataset: 'monthly_plans' | 'water_quality_tests';
  workspace: TenantWorkspaceData;
  scope: FivePortalExcelScope;
}): Promise<{
  accepted: T[];
  quarantined: WorkbookValidationRowError[];
  headerMapping: Record<string, number>;
}> {
  const { bytes, dataset, workspace, scope } = params;
  if (dataset === 'monthly_plans' && !['vendor_admin', 'client_portal'].includes(scope.role)) {
    throw new Error(`HTTP 403 Forbidden: Role '${scope.role}' cannot import monthly plans.`);
  }
  if (
    dataset === 'water_quality_tests' &&
    !['vendor_admin', 'water_source_portal'].includes(scope.role)
  ) {
    throw new Error(
      `HTTP 403 Forbidden: Role '${scope.role}' cannot import water quality tests.`,
    );
  }

  const zipFiles = await readZipEntries(bytes);
  const sheetXmlBytes = zipFiles.get('xl/worksheets/sheet1.xml');
  if (!sheetXmlBytes) {
    throw new Error('Missing worksheet xl/worksheets/sheet1.xml in workbook.');
  }
  const sheetXml = new TextDecoder().decode(sheetXmlBytes);
  const rawRows = parseWorksheetXmlRows(sheetXml, []);
  if (rawRows.length === 0) {
    return { accepted: [], quarantined: [], headerMapping: {} };
  }

  const headerRow = rawRows[0].map(normalizeHeaderKey);
  const headerMapping: Record<string, number> = {};
  headerRow.forEach((h, idx) => {
    if (h) headerMapping[h] = idx;
  });

  const cell = (row: string[], ...keys: string[]): string => {
    for (const k of keys) {
      const idx = headerMapping[normalizeHeaderKey(k)];
      if (idx !== undefined && row[idx] !== undefined) {
        return String(row[idx]).trim();
      }
    }
    return '';
  };

  const accepted: T[] = [];
  const quarantined: WorkbookValidationRowError[] = [];

  for (let i = 1; i < rawRows.length; i++) {
    const r = rawRows[i];
    if (r.every((v) => !String(v ?? '').trim())) continue;
    const rowNum = i + 1;

    if (dataset === 'monthly_plans') {
      const month = cell(r, 'month_yyyy_mm', 'month');
      const benId = Number(cell(r, 'beneficiary_id', 'facility_id'));
      const targetL = Number(cell(r, 'target_liters', 'monthly_target_liters'));
      const rowClientId =
        scope.role === 'client_portal'
          ? scope.clientId ?? ''
          : cell(r, 'client_id') || workspace.clients[0]?.clientId || '';
      const fac = workspace.facilities.find((f) => f.id === benId);

      if (!/^\d{4}-\d{2}$/.test(month)) {
        quarantined.push({ row: rowNum, errorCode: 'INVALID_MONTH', reason: `Month '${month}' must be YYYY-MM.` });
        continue;
      }
      if (!fac) {
        quarantined.push({ row: rowNum, errorCode: 'UNKNOWN_FACILITY', reason: `Beneficiary ID ${benId} not found.` });
        continue;
      }
      if (scope.role === 'client_portal' && fac.clientId !== scope.clientId) {
        quarantined.push({ row: rowNum, errorCode: 'UNAUTHORIZED_SCOPE', reason: `Facility #${benId} belongs to another client.` });
        continue;
      }
      if (!Number.isFinite(targetL) || targetL <= 0) {
        quarantined.push({ row: rowNum, errorCode: 'INVALID_TARGET', reason: `Target liters must be > 0 (got '${targetL}').` });
        continue;
      }

      const rawStatus = cell(r, 'status') || 'approved';
      const validStatuses: MonthlyPlanStatus[] = ['draft', 'approved', 'in_progress', 'completed', 'cancelled'];
      const status: MonthlyPlanStatus = validStatuses.includes(rawStatus as MonthlyPlanStatus)
        ? (rawStatus as MonthlyPlanStatus)
        : 'approved';

      const plan: MonthlyPlan = {
        id: cell(r, 'plan_id') || `pln-imp-${Date.now()}-${i}`,
        clientId: rowClientId,
        contractId: cell(r, 'contract_id') || fac.contractId || '',
        beneficiaryId: benId,
        monthYyyyMm: month,
        targetLiters: targetL,
        approvedSourceId: cell(r, 'approved_source_id') || undefined,
        assignedSubcontractorId:
          scope.role === 'vendor_admin'
            ? cell(r, 'assigned_subcontractor_id') || undefined
            : undefined,
        status,
        createdAt: new Date().toISOString(),
      };
      accepted.push(plan as unknown as T);
    } else {
      const sourceId =
        scope.role === 'water_source_portal'
          ? scope.sourceId ?? ''
          : cell(r, 'source_id') || workspace.waterSources?.[0]?.id || '';
      const importedSourceId = cell(r, 'source_id');
      if (
        scope.role === 'water_source_portal' &&
        importedSourceId &&
        importedSourceId !== scope.sourceId
      ) {
        quarantined.push({ row: rowNum, errorCode: 'UNAUTHORIZED_SCOPE', reason: `Source '${importedSourceId}' outside session scope.` });
        continue;
      }
      const labName = cell(r, 'lab_name');
      const certRef = cell(r, 'certificate_ref');
      const ph = Number(cell(r, 'ph'));
      const turbidityNtu = Number(cell(r, 'turbidity_ntu', 'turbidity'));
      const frcMgL = Number(cell(r, 'frc_mg_l', 'frc'));
      const fecalColiformCfu = Number(cell(r, 'fecal_coliform_cfu', 'coliform') || '0');

      if (!labName || !certRef) {
        quarantined.push({ row: rowNum, errorCode: 'MISSING_CERT', reason: 'lab_name and certificate_ref are required.' });
        continue;
      }
      const bounds = checkWaterQualityTestBounds({ ph, turbidityNtu, frcMgL, fecalColiformCfu });
      if (!bounds.allowed) {
        quarantined.push({ row: rowNum, errorCode: 'LAB_OUT_OF_SPEC', reason: bounds.reasons.join(' ') });
        continue;
      }

      const rawType = cell(r, 'test_type') || 'periodic';
      const validTypes: WaterQualityTestType[] = ['baseline', 'periodic', 'incident_retest'];
      const testType: WaterQualityTestType = validTypes.includes(rawType as WaterQualityTestType)
        ? (rawType as WaterQualityTestType)
        : 'periodic';

      const test: WaterQualityTest = {
        id: cell(r, 'test_id') || `wqt-imp-${Date.now()}-${i}`,
        sourceId,
        clientId: cell(r, 'client_id') || workspace.clients[0]?.clientId || '',
        contractId: cell(r, 'contract_id') || workspace.contracts[0]?.contractId,
        testType,
        ph,
        turbidityNtu,
        frcMgL,
        tds: Number(cell(r, 'tds') || '400'),
        fecalColiformCfu,
        labName,
        certificateRef: certRef,
        clientApprovalStatus: 'pending',
        expiresAt: cell(r, 'expires_at') || '2027-09-30',
        createdAt: new Date().toISOString(),
      };
      accepted.push(test as unknown as T);
    }
  }

  return { accepted, quarantined, headerMapping };
}
