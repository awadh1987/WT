/**
 * Dry-Run Multi-Sheet Workbook Manifest Router for:
 * - tenant_clint_Water_Trucking_template.xlsx (canonical Client v9/v9_3 + Beneficiaries & Water Sources)
 * - tenant_subcontractor_Water_Trucking_Template.xlsx (canonical Subcontractor v1/v1_2 + Beneficiaries & Water Sources)
 * - Legacy WTS 365-Day / Waybill workbooks
 */

import { WtsPortalRole } from '../types/erp';
import {
  ParsedBudgetLineRow,
  ParsedSubRateLineRow,
  WorkbookValidationRowError,
} from './excelWorkbook';

export type SheetRoutingStatus = 'Ready' | 'Read-Only Check' | 'Quarantined' | 'Empty';

export interface SheetManifestEntry {
  sheetName: string;
  detectedRows: number;
  targetModule: string;
  writable: boolean;
  defaultSelected: boolean;
  status: SheetRoutingStatus;
  warnings: string[];
  order: number;
}

export interface MultiSheetManifest {
  sheets: SheetManifestEntry[];
  writableSheetNames: string[];
  defaultSelectedSheets: string[];
  derivedWarnings: string[];
}

interface RoutingSpec {
  targetModule: string;
  writable: boolean;
  order: number;
}

const ROUTING_SPECS: Record<string, RoutingSpec> = {
  'unicef lta rates (ref)': { targetModule: 'lta_rates (Read-Only Verify)', writable: false, order: 1 },
  'reference lta rates': { targetModule: 'lta_rates (Read-Only Verify)', writable: false, order: 1 },
  'beneficiaries & hfs': { targetModule: 'beneficiaries_hf -> health_facilities + budget_lines', writable: true, order: 2 },
  'water sources': { targetModule: 'water_sources (Client Lab Approval Gated)', writable: true, order: 2 },
  'budget breakdown': { targetModule: 'health_facilities + budget_lines', writable: true, order: 2 },
  'subcontractor rate card': { targetModule: 'subcontractor_contracts + subcontractor_rate_lines', writable: true, order: 3 },
  'waybill & trip log': { targetModule: 'waybill_trip_logs -> daily_deliveries + earned_usd', writable: true, order: 4 },
  'waybill & frc log': { targetModule: 'waybill_trip_logs -> daily_deliveries', writable: true, order: 4 },
  'waybill & frc compliance': { targetModule: 'waybill_trip_logs -> daily_deliveries', writable: true, order: 4 },
  'daily delivery log': { targetModule: 'daily_deliveries (365-Day Matrix)', writable: true, order: 5 },
  '365-day delivery matrix': { targetModule: 'daily_deliveries (365-Day Matrix)', writable: true, order: 5 },
  'year calendar': { targetModule: 'workbook_reconciliation_snapshots (Synced Year)', writable: false, order: 6 },
  'periodic reports': { targetModule: 'workbook_reconciliation_snapshots (Rollup Audit)', writable: false, order: 6 },
  'executive dashboard': { targetModule: 'workbook_reconciliation_snapshots (KPI Audit)', writable: false, order: 6 },
};

export function buildWorkbookSheetManifest(params: {
  sheetNames: string[];
  sourceSheet: string;
  role: WtsPortalRole;
  acceptedDeliveriesCount: number;
  quarantinedRows: WorkbookValidationRowError[];
  budgetLines: ParsedBudgetLineRow[];
  subRateLines: ParsedSubRateLineRow[];
}): MultiSheetManifest {
  const {
    sheetNames,
    sourceSheet,
    role,
    acceptedDeliveriesCount,
    quarantinedRows,
    budgetLines,
    subRateLines,
  } = params;

  const entries: SheetManifestEntry[] = [];
  const derivedWarnings: string[] = [];
  const sourceLower = sourceSheet.trim().toLowerCase();

  for (const sheetName of sheetNames) {
    const norm = sheetName.trim().toLowerCase();
    const spec = ROUTING_SPECS[norm];
    if (!spec) {
      entries.push({
        sheetName,
        detectedRows: 0,
        targetModule: 'Unrecognized Sheet',
        writable: false,
        defaultSelected: false,
        status: 'Quarantined',
        warnings: ['Unrecognized sheet name; ignored during import'],
        order: 99,
      });
      continue;
    }

    let writable = spec.writable;
    let detectedRows = 0;
    let status: SheetRoutingStatus = 'Read-Only Check';
    const warnings: string[] = [];

    if (norm === 'unicef lta rates (ref)' || norm === 'reference lta rates') {
      detectedRows = 28;
      writable = false;
      status = 'Read-Only Check';
    } else if (norm === 'beneficiaries & hfs') {
      detectedRows = budgetLines.length;
      if (role !== 'vendor_admin' && role !== 'client_portal') {
        writable = false;
        warnings.push(`Role '${role}' cannot write Beneficiaries & HFs`);
      }
      status = detectedRows > 0 && writable ? 'Ready' : writable ? 'Empty' : 'Read-Only Check';
    } else if (norm === 'water sources') {
      detectedRows = 0;
      if (role !== 'vendor_admin') {
        writable = false;
        warnings.push('Only Vendor Admin can register Water Sources');
      }
      status = writable ? 'Empty' : 'Read-Only Check';
    } else if (norm === 'budget breakdown') {
      detectedRows = budgetLines.length;
      if (role !== 'vendor_admin' && role !== 'client_portal') {
        writable = false;
        warnings.push(`Role '${role}' cannot write Budget Breakdown`);
      }
      status = detectedRows > 0 && writable ? 'Ready' : writable ? 'Empty' : 'Read-Only Check';
    } else if (norm === 'subcontractor rate card') {
      detectedRows = subRateLines.length;
      if (role !== 'vendor_admin') {
        writable = false;
        warnings.push('Only Vendor Admin can author Subcontractor Rate Card');
      }
      status = detectedRows > 0 && writable ? 'Ready' : writable ? 'Empty' : 'Read-Only Check';
    } else if (
      norm === 'waybill & trip log' ||
      norm === 'waybill & frc log' ||
      norm === 'waybill & frc compliance'
    ) {
      const isActiveSource = sourceLower === norm;
      detectedRows = isActiveSource ? acceptedDeliveriesCount : 0;
      if (role !== 'vendor_admin' && role !== 'subcontractor_portal') {
        writable = false;
      }
      if (isActiveSource && quarantinedRows.length > 0) {
        warnings.push(`${quarantinedRows.length} malformed row(s) quarantined`);
      }
      status =
        isActiveSource && detectedRows === 0 && quarantinedRows.length > 0
          ? 'Quarantined'
          : detectedRows > 0 && writable
            ? 'Ready'
            : writable
              ? 'Empty'
              : 'Read-Only Check';
    } else if (norm === 'daily delivery log' || norm === '365-day delivery matrix') {
      const isActiveSource = sourceLower === norm;
      detectedRows = isActiveSource ? acceptedDeliveriesCount : 0;
      if (role !== 'vendor_admin' && role !== 'subcontractor_portal') {
        writable = false;
      }
      if (isActiveSource && quarantinedRows.length > 0) {
        warnings.push(`${quarantinedRows.length} row(s) quarantined`);
      }
      status =
        isActiveSource && detectedRows === 0 && quarantinedRows.length > 0
          ? 'Quarantined'
          : detectedRows > 0 && writable
            ? 'Ready'
            : writable
              ? 'Empty'
              : 'Read-Only Check';
    } else {
      writable = false;
      status = 'Read-Only Check';
      if (norm === 'periodic reports' || norm === 'executive dashboard') {
        warnings.push('Derived totals are cross-checked against server formulas on commit');
      }
    }

    entries.push({
      sheetName,
      detectedRows,
      targetModule: spec.targetModule,
      writable,
      defaultSelected: writable && detectedRows > 0,
      status,
      warnings,
      order: spec.order,
    });
  }

  entries.sort((a, b) => a.order - b.order);

  const writableSheetNames = entries.filter((e) => e.writable).map((e) => e.sheetName);
  const defaultSelectedSheets = entries.filter((e) => e.defaultSelected).map((e) => e.sheetName);

  if (
    entries.some((e) => e.sheetName.toLowerCase() === 'periodic reports') &&
    acceptedDeliveriesCount === 0 &&
    (budgetLines.length > 0 || subRateLines.length > 0)
  ) {
    derivedWarnings.push(
      'Derived sheets (Executive Dashboard / Periodic Reports) will recalculate automatically from server totals after commit',
    );
  }

  return {
    sheets: entries,
    writableSheetNames,
    defaultSelectedSheets,
    derivedWarnings,
  };
}
