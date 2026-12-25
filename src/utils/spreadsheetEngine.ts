/**
 * Pure Spreadsheet Command Engine for WorkbookWorkspace:
 * - Multi-step Undo (Ctrl+Z) / Redo (Ctrl+Y) snapshot stack covering ALL 6 editable sheets
 *   (Budget Breakdown, Subcontractor Rate Card, Daily Delivery Log 365, Waybill & Trip Log,
 *   Beneficiaries & HFs, Water Sources) + JSONB custom columns + staged Add/Duplicate/Delete/Restore
 * - Cut / Copy / Paste (single value & multi-cell Excel/Sheets TSV block) across ALL editable sheets
 * - Clear Cell(s), Fill Down (column-aware), Find & Replace (Find Next / Replace / Replace All)
 * - Live Selection Stats (SUM, AVG, MIN, MAX, COUNT) over single or multi-cell selections
 */

import { DailyDelivery, HealthFacility, SubcontractorRate, WaterSource } from '../types/erp';

export type EditableSheetKind =
  | 'budget'
  | 'rate_card'
  | 'daily_log'
  | 'waybills'
  | 'beneficiaries'
  | 'sources';

export type EntityDeleteKind =
  | 'facility'
  | 'budget_line'
  | 'subcontractor_rate_line'
  | 'waybill_trip_log'
  | 'beneficiary_hf'
  | 'water_source';

export interface PendingEntityRef {
  entityType: EntityDeleteKind;
  entityId: string;
}

export interface WaybillDraftPatch {
  deliveryDate?: string;
  waybillNo?: string;
  facilityId?: number;
  facilityName?: string;
  truckPlate?: string;
  driverName?: string;
  qtyLiters?: number;
  frcMgL?: number;
  tankerClean?: boolean;
  remarks?: string;
}

export interface SubRateDraftPatch extends Partial<SubcontractorRate> {
  facilityName?: string;
  subcontractorName?: string;
  governorateArea?: string;
  assignedMonthlyLiters?: number;
  durationMonths?: number;
  kmAsphalt?: number;
  kmNonAsphalt?: number;
  kmPumpy?: number;
}

export interface WaterSourceDraftPatch {
  code?: string;
  name?: string;
  governorate?: string;
  district?: string;
  authorityApprovalNo?: string;
  dailyCapacityM3?: number;
  costPerM3Usd?: number;
  ownerName?: string;
}

export type WorkbookLockScope = 'cell' | 'row' | 'column' | 'sheet';

export interface WorkbookCellLock {
  id: string;
  sheet_key: string;
  lock_scope: WorkbookLockScope;
  row_id: string;
  col_key: string;
  reason: string;
  locked_by: string;
  locked_at: string;
}

export const FRONTEND_TO_BACKEND_SHEET_KEY: Record<string, string> = {
  budget: 'budget_breakdown',
  budget_breakdown: 'budget_breakdown',
  rate_card: 'subcontractor_rate_card',
  subcontractor_rate_card: 'subcontractor_rate_card',
  daily_log: 'daily_delivery_log',
  daily_delivery_log: 'daily_delivery_log',
  waybills: 'waybill_trip_log',
  waybill_trip_log: 'waybill_trip_log',
  beneficiaries: 'beneficiaries_hf',
  beneficiaries_hf: 'beneficiaries_hf',
  sources: 'water_sources',
  water_sources: 'water_sources',
};

const FIELD_LOCK_ALIASES: Record<string, string[]> = {
  name: ['name', 'facility_name', 'hf_name'],
  facility_name: ['facility_name', 'name', 'hf_name'],
  facilityName: ['facilityName', 'facility_name', 'name'],
  clientId: ['clientId', 'client_id', 'client_name'],
  subcontractorId: ['subcontractorId', 'subcontractor_id', 'subcontractor_name'],
  ltaRateId: ['ltaRateId', 'lta_rate_id', 'hub_destination'],
  monthlyLiters: ['monthlyLiters', 'monthly_liters', 'target_monthly_liters'],
  durationMonths: ['durationMonths', 'duration_months'],
  kmAsphalt: ['kmAsphalt', 'km_asphalt'],
  kmNonAsphalt: ['kmNonAsphalt', 'km_non_asphalt'],
  kmPumpy: ['kmPumpy', 'km_pumpy'],
  waterCostM3: ['waterCostM3', 'water_rate_usd_m3'],
  asphaltKmRate: ['asphaltKmRate', 'asphalt_rate_usd_km'],
  nonAsphaltKmRate: ['nonAsphaltKmRate', 'non_asphalt_rate_usd_km'],
  pumpyKmRate: ['pumpyKmRate', 'pumpy_rate_usd_km'],
  deliveryDate: ['deliveryDate', 'delivery_date'],
  waybillNo: ['waybillNo', 'waybill_dn_no'],
  truckPlate: ['truckPlate', 'truck_plate'],
  driverName: ['driverName', 'driver_name_phone'],
  qtyLiters: ['qtyLiters', 'qty_liters', 'qty_delivered_liters'],
  frcMgL: ['frcMgL', 'frc_chlorine_mg_l', 'frc_mg_l'],
  authorityApprovalNo: ['authorityApprovalNo', 'authority_approval_no'],
  dailyCapacityM3: ['dailyCapacityM3', 'daily_capacity_m3'],
  costPerM3Usd: ['costPerM3Usd', 'cost_per_m3_usd'],
};

export function normalizeSheetKeyForLocks(sheet: string): string {
  const k = String(sheet || '').trim().toLowerCase();
  return FRONTEND_TO_BACKEND_SHEET_KEY[k] ?? k;
}

export function normalizeColKeyForLocks(field: string): string {
  const aliases = FIELD_LOCK_ALIASES[field];
  return aliases ? aliases[1] ?? field : field;
}

export function findWorkbookLock(
  locks: WorkbookCellLock[] | undefined,
  target: { sheet: string; rowId?: string; colKey?: string },
): WorkbookCellLock | null {
  if (!locks || locks.length === 0) return null;
  const sk = normalizeSheetKeyForLocks(target.sheet);
  const rid = String(target.rowId ?? '').trim();
  const ck = String(target.colKey ?? '').trim();
  const colAliases = new Set<string>(ck ? [ck, ...(FIELD_LOCK_ALIASES[ck] ?? [])] : []);

  for (const lck of locks) {
    if (normalizeSheetKeyForLocks(lck.sheet_key) !== sk) continue;
    if (lck.lock_scope === 'sheet') return lck;
    if (lck.lock_scope === 'row' && rid && lck.row_id === rid) return lck;
    if (lck.lock_scope === 'column' && ck && colAliases.has(lck.col_key)) return lck;
    if (lck.lock_scope === 'cell' && rid && lck.row_id === rid && (!ck || colAliases.has(lck.col_key))) {
      return lck;
    }
  }
  return null;
}

export function isTargetLocked(
  locks: WorkbookCellLock[] | undefined,
  target: UniversalCellTarget,
): WorkbookCellLock | null {
  return findWorkbookLock(locks, {
    sheet: target.sheetKey || target.sheet,
    rowId: target.rowId,
    colKey: target.isoDate || target.field,
  });
}

export interface PendingRowAdd {
  tempId: string;
  sheet: 'budget' | 'rate_card' | 'waybills' | 'beneficiaries' | 'sources';
  anchorRowId?: string;
  position?: 'above' | 'below' | 'end';
  data: Record<string, unknown>;
}

export interface SpreadsheetDraftState {
  facDrafts: Record<number, Partial<HealthFacility>>;
  cellDrafts: Record<string, number>;
  subRateDrafts: Record<number, SubRateDraftPatch>;
  waybillDrafts: Record<string, WaybillDraftPatch>;
  waterSourceDrafts: Record<string, WaterSourceDraftPatch>;
  customFieldDrafts: Record<string, Record<string, string>>;
  facilityEditModes: Record<string, 'rename_global' | 'reassign_row'>;
  pendingAdds: PendingRowAdd[];
  pendingSoftDeletes: number[];
  pendingRestores: number[];
  pendingEntityDeletes: PendingEntityRef[];
  pendingEntityRestores: PendingEntityRef[];
}

export interface SpreadsheetHistoryState {
  past: SpreadsheetDraftState[];
  present: SpreadsheetDraftState;
  future: SpreadsheetDraftState[];
}

export const EMPTY_SPREADSHEET_DRAFT: SpreadsheetDraftState = {
  facDrafts: {},
  cellDrafts: {},
  subRateDrafts: {},
  waybillDrafts: {},
  waterSourceDrafts: {},
  customFieldDrafts: {},
  facilityEditModes: {},
  pendingAdds: [],
  pendingSoftDeletes: [],
  pendingRestores: [],
  pendingEntityDeletes: [],
  pendingEntityRestores: [],
};

export function createInitialHistory(
  initial: SpreadsheetDraftState = EMPTY_SPREADSHEET_DRAFT,
): SpreadsheetHistoryState {
  return {
    past: [],
    present: cloneDraftState(initial),
    future: [],
  };
}

export function cloneDraftState(s: SpreadsheetDraftState): SpreadsheetDraftState {
  return {
    facDrafts: Object.fromEntries(
      Object.entries(s.facDrafts ?? {}).map(([k, v]) => [Number(k), { ...v }]),
    ),
    cellDrafts: { ...(s.cellDrafts ?? {}) },
    subRateDrafts: Object.fromEntries(
      Object.entries(s.subRateDrafts ?? {}).map(([k, v]) => [Number(k), { ...v }]),
    ),
    waybillDrafts: Object.fromEntries(
      Object.entries(s.waybillDrafts ?? {}).map(([k, v]) => [k, { ...v }]),
    ),
    waterSourceDrafts: Object.fromEntries(
      Object.entries(s.waterSourceDrafts ?? {}).map(([k, v]) => [k, { ...v }]),
    ),
    customFieldDrafts: Object.fromEntries(
      Object.entries(s.customFieldDrafts ?? {}).map(([k, v]) => [k, { ...v }]),
    ),
    facilityEditModes: { ...(s.facilityEditModes ?? {}) },
    pendingAdds: (s.pendingAdds ?? []).map((a) => ({ ...a, data: { ...a.data } })),
    pendingSoftDeletes: [...(s.pendingSoftDeletes ?? [])],
    pendingRestores: [...(s.pendingRestores ?? [])],
    pendingEntityDeletes: (s.pendingEntityDeletes ?? []).map((e) => ({ ...e })),
    pendingEntityRestores: (s.pendingEntityRestores ?? []).map((e) => ({ ...e })),
  };
}

export function countDirtyDraftOperations(s: SpreadsheetDraftState): number {
  const customFieldCellCount = Object.values(s.customFieldDrafts ?? {}).reduce(
    (sum, rec) => sum + Object.keys(rec).length,
    0,
  );
  return (
    Object.keys(s.facDrafts ?? {}).length +
    Object.keys(s.cellDrafts ?? {}).length +
    Object.keys(s.subRateDrafts ?? {}).length +
    Object.keys(s.waybillDrafts ?? {}).length +
    Object.keys(s.waterSourceDrafts ?? {}).length +
    customFieldCellCount +
    (s.pendingAdds ?? []).length +
    (s.pendingSoftDeletes ?? []).length +
    (s.pendingRestores ?? []).length +
    (s.pendingEntityDeletes ?? []).length +
    (s.pendingEntityRestores ?? []).length
  );
}

export function pushSpreadsheetDraft(
  history: SpreadsheetHistoryState,
  updater: (cur: SpreadsheetDraftState) => SpreadsheetDraftState,
  maxDepth = 60,
): SpreadsheetHistoryState {
  const nextPresent = updater(cloneDraftState(history.present));
  const nextPast = [...history.past, cloneDraftState(history.present)];
  if (nextPast.length > maxDepth) {
    nextPast.splice(0, nextPast.length - maxDepth);
  }
  return {
    past: nextPast,
    present: nextPresent,
    future: [],
  };
}

export function undoSpreadsheetHistory(history: SpreadsheetHistoryState): SpreadsheetHistoryState {
  if (history.past.length === 0) return history;
  const previous = history.past[history.past.length - 1];
  return {
    past: history.past.slice(0, -1),
    present: cloneDraftState(previous),
    future: [cloneDraftState(history.present), ...history.future],
  };
}

export function redoSpreadsheetHistory(history: SpreadsheetHistoryState): SpreadsheetHistoryState {
  if (history.future.length === 0) return history;
  const next = history.future[0];
  return {
    past: [...history.past, cloneDraftState(history.present)],
    present: cloneDraftState(next),
    future: history.future.slice(1),
  };
}

export function resetSpreadsheetHistory(): SpreadsheetHistoryState {
  return createInitialHistory(EMPTY_SPREADSHEET_DRAFT);
}

export type EditableBudgetField =
  | 'facilityCode'
  | 'name'
  | 'clientId'
  | 'ltaRateId'
  | 'governorate'
  | 'district'
  | 'monthlyLiters'
  | 'durationMonths'
  | 'kmAsphalt'
  | 'kmNonAsphalt'
  | 'kmPumpy';

export type EditableRateCardField =
  | 'facilityName'
  | 'subcontractorId'
  | 'governorateArea'
  | 'assignedMonthlyLiters'
  | 'durationMonths'
  | 'waterCostM3'
  | 'asphaltKmRate'
  | 'nonAsphaltKmRate'
  | 'pumpyKmRate'
  | 'kmAsphalt'
  | 'kmNonAsphalt'
  | 'kmPumpy';

export type EditableWaybillField =
  | 'deliveryDate'
  | 'waybillNo'
  | 'facilityId'
  | 'facilityName'
  | 'truckPlate'
  | 'driverName'
  | 'qtyLiters'
  | 'frcMgL';

export type EditableWaterSourceField =
  | 'code'
  | 'name'
  | 'governorate'
  | 'authorityApprovalNo'
  | 'dailyCapacityM3'
  | 'costPerM3Usd';

export const NUMERIC_BUDGET_FIELDS: EditableBudgetField[] = [
  'monthlyLiters',
  'durationMonths',
  'kmAsphalt',
  'kmNonAsphalt',
  'kmPumpy',
];

export interface SheetEditPermissions {
  canEditClient: boolean;
  canEditVendor: boolean;
  canEditDaily: boolean;
  canEditWaybill: boolean;
  canEditSource: boolean;
}

export interface UniversalCellTarget {
  sheet: EditableSheetKind;
  rowId: string;
  field: string;
  isCustom?: boolean;
  sheetKey?: string;
  isoDate?: string;
  readOnly?: boolean;
}

function parseCleanNumber(raw: string): number | null {
  const cleaned = raw.replace(/[,$\s%]/g, '').trim();
  if (cleaned === '') return 0;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

/**
 * Sets a single editable cell's value in draft state (used by inline edits, fx bar, Cut/Clear, Paste).
 * Respects RBAC and returns unchanged draft if target is read-only or unauthorized.
 */
export function applySetCellValueToDraft(
  draft: SpreadsheetDraftState,
  target: UniversalCellTarget,
  rawValue: string,
  perms: SheetEditPermissions,
  locks?: WorkbookCellLock[],
): SpreadsheetDraftState {
  if (target.readOnly) return draft;
  if (isTargetLocked(locks, target)) return draft;
  const next = cloneDraftState(draft);

  // Staged new row edit (tempId starts with "new-")
  if (target.rowId.startsWith('new-')) {
    const addIdx = next.pendingAdds.findIndex((a) => a.tempId === target.rowId);
    if (addIdx < 0) return draft;
    const item = next.pendingAdds[addIdx];
    const numericFields = new Set([
      'monthlyLiters',
      'durationMonths',
      'kmAsphalt',
      'kmNonAsphalt',
      'kmPumpy',
      'waterCostM3',
      'asphaltKmRate',
      'nonAsphaltKmRate',
      'pumpyKmRate',
      'qtyLiters',
      'frcMgL',
      'dailyCapacityM3',
      'costPerM3Usd',
    ]);
    if (target.isCustom && target.sheetKey) {
      const rk = `${target.sheetKey}:${target.rowId}`;
      next.customFieldDrafts[rk] = { ...(next.customFieldDrafts[rk] ?? {}), [target.field]: rawValue };
      return next;
    }
    if (numericFields.has(target.field)) {
      const n = parseCleanNumber(rawValue);
      if (n === null || n < 0) return draft;
      item.data[target.field] =
        target.field === 'durationMonths'
          ? Math.max(1, Math.round(n))
          : target.field === 'monthlyLiters' || target.field === 'qtyLiters'
            ? Math.max(0, Math.round(n))
            : n;
    } else {
      item.data[target.field] = rawValue;
    }
    return next;
  }

  // Custom JSONB column
  if (target.isCustom && target.sheetKey) {
    const canCustom =
      (target.sheet === 'budget' || target.sheet === 'beneficiaries')
        ? perms.canEditClient
        : target.sheet === 'rate_card'
          ? perms.canEditVendor
          : target.sheet === 'waybills'
            ? perms.canEditWaybill
            : target.sheet === 'sources'
              ? perms.canEditSource
              : false;
    if (!canCustom) return draft;
    const rk = `${target.sheetKey}:${target.rowId}`;
    next.customFieldDrafts[rk] = { ...(next.customFieldDrafts[rk] ?? {}), [target.field]: rawValue };
    return next;
  }

  if (target.sheet === 'budget' || target.sheet === 'beneficiaries') {
    const fid = Number(target.rowId);
    if (!Number.isFinite(fid)) return draft;
    const fld = target.field as EditableBudgetField;
    const isVendorField =
      fld === 'kmAsphalt' || fld === 'kmNonAsphalt' || fld === 'kmPumpy' || fld === 'clientId';
    if (isVendorField && !perms.canEditVendor) return draft;
    if (!isVendorField && !perms.canEditClient) return draft;

    const patch: Partial<HealthFacility> = { ...(next.facDrafts[fid] ?? {}) };
    if (
      fld === 'name' ||
      fld === 'facilityCode' ||
      fld === 'clientId' ||
      fld === 'governorate' ||
      fld === 'district'
    ) {
      patch[fld] = rawValue;
    } else if (fld === 'ltaRateId') {
      const n = parseCleanNumber(rawValue);
      if (n === null || n <= 0) return draft;
      patch.ltaRateId = Math.round(n);
    } else {
      const n = parseCleanNumber(rawValue);
      if (n === null || n < 0) return draft;
      patch[fld] =
        fld === 'durationMonths'
          ? Math.max(1, Math.round(n))
          : fld === 'monthlyLiters'
            ? Math.max(0, Math.round(n))
            : n;
    }
    next.facDrafts[fid] = patch;
    return next;
  }

  if (target.sheet === 'rate_card') {
    if (!perms.canEditVendor) return draft;
    const rid = Number(target.rowId);
    if (!Number.isFinite(rid)) return draft;
    const fld = target.field as EditableRateCardField;
    if (fld === 'facilityName' || fld === 'subcontractorId' || fld === 'governorateArea') {
      next.subRateDrafts[rid] = { ...(next.subRateDrafts[rid] ?? {}), [fld]: rawValue };
      return next;
    }
    const n = parseCleanNumber(rawValue);
    if (n === null || n < 0) return draft;
    const val =
      fld === 'durationMonths'
        ? Math.max(1, Math.round(n))
        : fld === 'assignedMonthlyLiters'
          ? Math.max(0, Math.round(n))
          : n;
    next.subRateDrafts[rid] = { ...(next.subRateDrafts[rid] ?? {}), [fld]: val };
    return next;
  }

  if (target.sheet === 'daily_log') {
    if (!perms.canEditDaily) return draft;
    const iso = target.isoDate || target.field;
    const n = parseCleanNumber(rawValue);
    if (n === null || n < 0) return draft;
    next.cellDrafts[`${target.rowId}|${iso}`] = Math.max(0, Math.round(n));
    return next;
  }

  if (target.sheet === 'waybills') {
    if (!perms.canEditWaybill) return draft;
    const fld = target.field as EditableWaybillField;
    const patch: WaybillDraftPatch = { ...(next.waybillDrafts[target.rowId] ?? {}) };
    if (fld === 'qtyLiters' || fld === 'frcMgL' || fld === 'facilityId') {
      const n = parseCleanNumber(rawValue);
      if (n === null || n < 0) return draft;
      if (fld === 'frcMgL' && n > 5) return draft;
      patch[fld] =
        fld === 'qtyLiters' || fld === 'facilityId'
          ? Math.max(0, Math.round(n))
          : Number(n.toFixed(2));
    } else {
      patch[fld] = rawValue;
    }
    next.waybillDrafts[target.rowId] = patch;
    return next;
  }

  if (target.sheet === 'sources') {
    if (!perms.canEditSource) return draft;
    const fld = target.field as EditableWaterSourceField;
    if (fld === 'costPerM3Usd' && !perms.canEditVendor) return draft;
    const patch: WaterSourceDraftPatch = { ...(next.waterSourceDrafts[target.rowId] ?? {}) };
    if (fld === 'dailyCapacityM3' || fld === 'costPerM3Usd') {
      const n = parseCleanNumber(rawValue);
      if (n === null || n < 0) return draft;
      patch[fld] = n;
    } else {
      patch[fld] = rawValue;
    }
    next.waterSourceDrafts[target.rowId] = patch;
    return next;
  }

  return draft;
}

/**
 * Clears one or more editable cells (0 for numeric/delivery, 1 for durationMonths, '' for text/custom).
 * Never mutates read-only / locked / formula cells.
 */
export function applyClearCellsToDraft(
  draft: SpreadsheetDraftState,
  targets: UniversalCellTarget[],
  perms: SheetEditPermissions,
  locks?: WorkbookCellLock[],
): SpreadsheetDraftState {
  let acc = draft;
  const numericFields = new Set([
    'monthlyLiters',
    'durationMonths',
    'kmAsphalt',
    'kmNonAsphalt',
    'kmPumpy',
    'waterCostM3',
    'asphaltKmRate',
    'nonAsphaltKmRate',
    'pumpyKmRate',
    'qtyLiters',
    'frcMgL',
    'dailyCapacityM3',
    'costPerM3Usd',
  ]);
  for (const tgt of targets) {
    if (tgt.readOnly || isTargetLocked(locks, tgt)) continue;
    const clearedVal =
      tgt.sheet === 'daily_log'
        ? '0'
        : tgt.field === 'durationMonths'
          ? '1'
          : !tgt.isCustom && numericFields.has(tgt.field)
            ? '0'
            : '';
    acc = applySetCellValueToDraft(acc, tgt, clearedVal, perms, locks);
  }
  return acc;
}

export function applyFillDownToDraft(
  draft: SpreadsheetDraftState,
  orderedRows: HealthFacility[],
  selectedIds: number[],
  allowVendorFields: boolean,
): SpreadsheetDraftState {
  const targets = orderedRows.filter((f) => selectedIds.includes(f.id));
  if (targets.length < 2) return draft;
  const src = { ...targets[0], ...(draft.facDrafts[targets[0].id] ?? {}) };
  const next = cloneDraftState(draft);
  for (const row of targets.slice(1)) {
    next.facDrafts[row.id] = {
      ...(next.facDrafts[row.id] ?? {}),
      monthlyLiters: src.monthlyLiters,
      durationMonths: src.durationMonths,
      ...(allowVendorFields
        ? {
            kmAsphalt: src.kmAsphalt,
            kmNonAsphalt: src.kmNonAsphalt,
            kmPumpy: src.kmPumpy,
          }
        : {}),
    };
  }
  return next;
}

/**
 * Universal Column-Aware Fill Down: copies the active cell's value down across
 * targetRowIds in the exact same column on ANY editable sheet (including Daily Delivery Log 365
 * and custom JSONB columns).
 */
export function applyFillDownColumnToDraft(
  draft: SpreadsheetDraftState,
  sourceTarget: UniversalCellTarget,
  sourceValue: string,
  targetRowIds: string[],
  perms: SheetEditPermissions,
  locks?: WorkbookCellLock[],
): SpreadsheetDraftState {
  if (sourceTarget.readOnly || targetRowIds.length === 0) return draft;
  let acc = draft;
  for (const rid of targetRowIds) {
    if (rid === sourceTarget.rowId) continue;
    const dest = { ...sourceTarget, rowId: rid };
    if (isTargetLocked(locks, dest)) continue;
    acc = applySetCellValueToDraft(acc, dest, sourceValue, perms, locks);
  }
  return acc;
}

export function applyTsvPasteToDraft(
  draft: SpreadsheetDraftState,
  orderedRows: HealthFacility[],
  startRowIndex: number,
  startField: EditableBudgetField,
  tsvText: string,
  opts: { canEditClient: boolean; canEditVendor: boolean; locks?: WorkbookCellLock[] },
): SpreadsheetDraftState {
  const fieldOrder: EditableBudgetField[] = [
    'name',
    'monthlyLiters',
    'durationMonths',
    'kmAsphalt',
    'kmNonAsphalt',
    'kmPumpy',
  ];
  const startColIdx = fieldOrder.indexOf(startField);
  if (startColIdx < 0 || !tsvText) return draft;

  const next = cloneDraftState(draft);
  const lines = tsvText.replace(/\r\n/g, '\n').trimEnd().split('\n');
  lines.forEach((line, rOff) => {
    const target = orderedRows[startRowIndex + rOff];
    if (!target) return;
    const cells = line.split('\t');
    const patch: Partial<HealthFacility> = { ...(next.facDrafts[target.id] ?? {}) };
    let touched = false;
    cells.forEach((rawCell, cOff) => {
      const fld = fieldOrder[startColIdx + cOff];
      if (!fld) return;
      if (findWorkbookLock(opts.locks, { sheet: 'budget', rowId: String(target.id), colKey: fld })) return;
      const isVendorField = fld === 'kmAsphalt' || fld === 'kmNonAsphalt' || fld === 'kmPumpy';
      if (isVendorField && !opts.canEditVendor) return;
      if (!isVendorField && !opts.canEditClient) return;

      if (fld === 'name' || fld === 'facilityCode') {
        const clean = rawCell.trim();
        if (clean) {
          patch[fld] = clean;
          touched = true;
        }
      } else if (
        fld === 'monthlyLiters' ||
        fld === 'durationMonths' ||
        fld === 'kmAsphalt' ||
        fld === 'kmNonAsphalt' ||
        fld === 'kmPumpy'
      ) {
        const num = Number(rawCell.replace(/[,$\s]/g, ''));
        if (!Number.isNaN(num) && num >= 0) {
          patch[fld] = fld === 'durationMonths' ? Math.max(1, Math.round(num)) : num;
          touched = true;
        }
      }
    });
    if (touched) {
      next.facDrafts[target.id] = patch;
    }
  });
  return next;
}

/**
 * Multi-row × multi-column TSV paste into the 365-day Daily Delivery Log matrix.
 */
export function applyTsvPasteToDailyLog(
  draft: SpreadsheetDraftState,
  orderedFacilityIds: number[],
  visibleDates: string[],
  startRowIdx: number,
  startDateIdx: number,
  tsvText: string,
  canEditDaily: boolean,
  locks?: WorkbookCellLock[],
): SpreadsheetDraftState {
  if (!canEditDaily || !tsvText || startRowIdx < 0 || startDateIdx < 0) return draft;
  const next = cloneDraftState(draft);
  const lines = tsvText.replace(/\r\n/g, '\n').trimEnd().split('\n');
  lines.forEach((line, rOff) => {
    const facId = orderedFacilityIds[startRowIdx + rOff];
    if (facId === undefined) return;
    const cells = line.split('\t');
    cells.forEach((rawCell, cOff) => {
      const isoDate = visibleDates[startDateIdx + cOff];
      if (!isoDate) return;
      if (findWorkbookLock(locks, { sheet: 'daily_log', rowId: String(facId), colKey: isoDate })) return;
      const n = parseCleanNumber(rawCell);
      if (n !== null && n >= 0) {
        next.cellDrafts[`${facId}|${isoDate}`] = Math.round(n);
      }
    });
  });
  return next;
}

/**
 * Multi-row × multi-column TSV paste into Subcontractor Rate Card.
 */
export function applyTsvPasteToRateCard(
  draft: SpreadsheetDraftState,
  orderedRates: Array<{ id: number }>,
  startRowIdx: number,
  startField: EditableRateCardField,
  tsvText: string,
  canEditVendor: boolean,
  locks?: WorkbookCellLock[],
): SpreadsheetDraftState {
  if (!canEditVendor || !tsvText || startRowIdx < 0) return draft;
  const fieldOrder = [
    'waterCostM3',
    'asphaltKmRate',
    'nonAsphaltKmRate',
    'pumpyKmRate',
  ] as const;
  const startColIdx = (fieldOrder as readonly string[]).indexOf(startField);
  if (startColIdx < 0) return draft;
  const next = cloneDraftState(draft);
  const lines = tsvText.replace(/\r\n/g, '\n').trimEnd().split('\n');
  lines.forEach((line, rOff) => {
    const row = orderedRates[startRowIdx + rOff];
    if (!row) return;
    const cells = line.split('\t');
    const patch: SubRateDraftPatch = { ...(next.subRateDrafts[row.id] ?? {}) };
    let touched = false;
    cells.forEach((rawCell, cOff) => {
      const fld = fieldOrder[startColIdx + cOff];
      if (!fld) return;
      if (findWorkbookLock(locks, { sheet: 'rate_card', rowId: String(row.id), colKey: fld })) return;
      const n = parseCleanNumber(rawCell);
      if (n !== null && n >= 0) {
        patch[fld] = n;
        touched = true;
      }
    });
    if (touched) next.subRateDrafts[row.id] = patch;
  });
  return next;
}

/**
 * Multi-row × multi-column TSV paste into Waybill & Trip Log (skips signed/locked rows).
 */
export function applyTsvPasteToWaybills(
  draft: SpreadsheetDraftState,
  orderedWaybills: Array<Pick<DailyDelivery, 'id' | 'podSigned'> & { rowKey?: string }>,
  startRowIdx: number,
  startField: EditableWaybillField,
  tsvText: string,
  canEditWaybill: boolean,
): SpreadsheetDraftState {
  if (!canEditWaybill || !tsvText || startRowIdx < 0) return draft;
  const fieldOrder: EditableWaybillField[] = [
    'deliveryDate',
    'waybillNo',
    'truckPlate',
    'driverName',
    'qtyLiters',
    'frcMgL',
  ];
  const startColIdx = fieldOrder.indexOf(startField);
  if (startColIdx < 0) return draft;
  let acc = draft;
  const perms: SheetEditPermissions = {
    canEditClient: false,
    canEditVendor: false,
    canEditDaily: false,
    canEditWaybill: true,
    canEditSource: false,
  };
  const lines = tsvText.replace(/\r\n/g, '\n').trimEnd().split('\n');
  lines.forEach((line, rOff) => {
    const row = orderedWaybills[startRowIdx + rOff];
    if (!row || row.podSigned) return;
    const rk = row.rowKey ?? String(row.id);
    const cells = line.split('\t');
    cells.forEach((rawCell, cOff) => {
      const fld = fieldOrder[startColIdx + cOff];
      if (!fld) return;
      acc = applySetCellValueToDraft(
        acc,
        { sheet: 'waybills', rowId: rk, field: fld },
        rawCell.trim(),
        perms,
      );
    });
  });
  return acc;
}

/**
 * Multi-row × multi-column TSV paste into Water Sources (respecting admin-only costPerM3Usd).
 */
export function applyTsvPasteToWaterSources(
  draft: SpreadsheetDraftState,
  orderedSources: Array<Pick<WaterSource, 'id'>>,
  startRowIdx: number,
  startField: EditableWaterSourceField,
  tsvText: string,
  opts: { canEditSource: boolean; canEditVendor: boolean },
): SpreadsheetDraftState {
  if (!opts.canEditSource || !tsvText || startRowIdx < 0) return draft;
  const fieldOrder: EditableWaterSourceField[] = [
    'code',
    'name',
    'governorate',
    'authorityApprovalNo',
    'dailyCapacityM3',
    'costPerM3Usd',
  ];
  const startColIdx = fieldOrder.indexOf(startField);
  if (startColIdx < 0) return draft;
  let acc = draft;
  const perms: SheetEditPermissions = {
    canEditClient: false,
    canEditVendor: opts.canEditVendor,
    canEditDaily: false,
    canEditWaybill: false,
    canEditSource: true,
  };
  const lines = tsvText.replace(/\r\n/g, '\n').trimEnd().split('\n');
  lines.forEach((line, rOff) => {
    const row = orderedSources[startRowIdx + rOff];
    if (!row) return;
    const cells = line.split('\t');
    cells.forEach((rawCell, cOff) => {
      const fld = fieldOrder[startColIdx + cOff];
      if (!fld) return;
      acc = applySetCellValueToDraft(
        acc,
        { sheet: 'sources', rowId: row.id, field: fld },
        rawCell.trim(),
        perms,
      );
    });
  });
  return acc;
}

export interface SearchableSheetCell {
  target: UniversalCellTarget;
  address: string;
  value: string;
}

export function findMatchingCells(
  cells: SearchableSheetCell[],
  findText: string,
): SearchableSheetCell[] {
  const needle = findText.trim().toLowerCase();
  if (!needle) return [];
  return cells.filter((c) => !c.target.readOnly && c.value.toLowerCase().includes(needle));
}

export function applyReplaceMatchesToDraft(
  draft: SpreadsheetDraftState,
  matches: SearchableSheetCell[],
  findText: string,
  replaceText: string,
  perms: SheetEditPermissions,
  onlyIndex?: number,
  locks?: WorkbookCellLock[],
): { draft: SpreadsheetDraftState; replacements: number } {
  const needle = findText.trim();
  if (!needle || matches.length === 0) return { draft, replacements: 0 };
  const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const regex = new RegExp(escaped, 'gi');
  const targets =
    onlyIndex !== undefined && onlyIndex >= 0 && onlyIndex < matches.length
      ? [matches[onlyIndex]]
      : matches;
  let acc = draft;
  let replacements = 0;
  for (const m of targets) {
    if (isTargetLocked(locks, m.target)) continue;
    const updated = m.value.replace(regex, replaceText);
    if (updated !== m.value) {
      const nextAcc = applySetCellValueToDraft(acc, m.target, updated, perms, locks);
      if (nextAcc !== acc) {
        acc = nextAcc;
        replacements += 1;
      }
    }
  }
  return { draft: acc, replacements };
}

/**
 * Parses multi-row TSV/CSV clipboard text into customized PendingRowAdd entries
 * for the active editable sheet (never silently cloning an existing HF/Subcontractor).
 */
export function parseTsvToNewRows(
  sheet: PendingRowAdd['sheet'],
  rawText: string,
  defaults: {
    clientId?: string;
    subcontractorId?: string;
    defaultLtaRateId?: number;
    defaultHubDest?: string;
    defaultFacilityId?: number;
  } = {},
): PendingRowAdd[] {
  const lines = rawText
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return [];
  const rows: PendingRowAdd[] = [];
  const ts = Date.now();

  lines.forEach((line, idx) => {
    const sep = line.includes('\t') ? '\t' : ',';
    const cols = line.split(sep).map((c) => c.replace(/^"|"$/g, '').trim());
    if (!cols[0]) return;
    const tempId = `new-${sheet}-paste-${ts}-${idx}`;

    if (sheet === 'budget' || sheet === 'beneficiaries') {
      const name = cols[0];
      const monthlyLiters = Math.max(1000, Math.round(parseCleanNumber(cols[1] ?? '') ?? 100000));
      const durationMonths = Math.max(1, Math.round(parseCleanNumber(cols[2] ?? '') ?? 3));
      const kmAsphalt = Math.max(0, parseCleanNumber(cols[3] ?? '') ?? 0);
      const kmNonAsphalt = Math.max(0, parseCleanNumber(cols[4] ?? '') ?? 0);
      const kmPumpy = Math.max(0, parseCleanNumber(cols[5] ?? '') ?? 0);
      rows.push({
        tempId,
        sheet,
        position: 'end',
        data: {
          name,
          hfCode: `HF-${String(idx + 1).padStart(3, '0')}`,
          clientId: defaults.clientId || '',
          ltaRateId: defaults.defaultLtaRateId ?? 15,
          hubDestination: defaults.defaultHubDest ?? 'Aden FO | Aden',
          governorate: 'Aden',
          monthlyLiters,
          durationMonths,
          kmAsphalt,
          kmNonAsphalt,
          kmPumpy,
        },
      });
    } else if (sheet === 'rate_card') {
      const facilityName = cols[0];
      const waterCostM3 = Math.max(0, parseCleanNumber(cols[1] ?? '') ?? 1.0);
      const asphaltKmRate = Math.max(0, parseCleanNumber(cols[2] ?? '') ?? 0.55);
      const nonAsphaltKmRate = Math.max(0, parseCleanNumber(cols[3] ?? '') ?? 0.65);
      const pumpyKmRate = Math.max(0, parseCleanNumber(cols[4] ?? '') ?? 0.8);
      const kmAsphalt = Math.max(0, parseCleanNumber(cols[5] ?? '') ?? 10);
      rows.push({
        tempId,
        sheet: 'rate_card',
        position: 'end',
        data: {
          subcontractorId: defaults.subcontractorId || '',
          facilityName,
          governorateArea: 'Aden',
          assignedMonthlyLiters: 100000,
          durationMonths: 3,
          waterCostM3,
          asphaltKmRate,
          nonAsphaltKmRate,
          pumpyKmRate,
          kmAsphalt,
          kmNonAsphalt: 0,
          kmPumpy: 0,
        },
      });
    } else if (sheet === 'waybills') {
      const deliveryDate = /^\d{4}-\d{2}-\d{2}$/.test(cols[0])
        ? cols[0]
        : new Date().toISOString().slice(0, 10);
      const waybillNo = cols[1] || `WB-${deliveryDate.replace(/-/g, '')}-${idx + 1}`;
      const facilityName = cols[2] || '';
      const qtyLiters = Math.max(1000, Math.round(parseCleanNumber(cols[3] ?? '') ?? 15000));
      const frcMgL = Math.min(5, Math.max(0, parseCleanNumber(cols[4] ?? '') ?? 0.35));
      rows.push({
        tempId,
        sheet: 'waybills',
        position: 'end',
        data: {
          deliveryDate,
          waybillNo,
          facilityId: defaults.defaultFacilityId ?? 0,
          facilityName,
          truckPlate: cols[5] || '',
          driverName: cols[6] || '',
          qtyLiters,
          frcMgL,
        },
      });
    } else if (sheet === 'sources') {
      rows.push({
        tempId,
        sheet: 'sources',
        position: 'end',
        data: {
          code: (cols[0] || `WS-${idx + 1}`).toUpperCase(),
          name: cols[1] || cols[0],
          governorate: cols[2] || 'Aden',
          authorityApprovalNo: cols[3] || '',
          dailyCapacityM3: Math.max(0, parseCleanNumber(cols[4] ?? '') ?? 200),
          costPerM3Usd: Math.max(0, parseCleanNumber(cols[5] ?? '') ?? 0.5),
        },
      });
    }
  });
  return rows;
}

export function applyFindAndReplaceToDraft(
  draft: SpreadsheetDraftState,
  rows: HealthFacility[],
  findText: string,
  replaceText: string,
): { draft: SpreadsheetDraftState; replacements: number } {
  const needle = findText.trim();
  if (!needle) return { draft, replacements: 0 };
  const next = cloneDraftState(draft);
  let replacements = 0;
  const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const regex = new RegExp(escaped, 'gi');
  for (const fac of rows) {
    const curName = next.facDrafts[fac.id]?.name ?? fac.name;
    if (regex.test(curName)) {
      regex.lastIndex = 0;
      next.facDrafts[fac.id] = {
        ...(next.facDrafts[fac.id] ?? {}),
        name: curName.replace(regex, replaceText),
      };
      replacements += 1;
    }
  }
  return { draft: next, replacements };
}

export function serializeSelectionToTsv(grid: string[][]): string {
  return grid.map((row) => row.join('\t')).join('\n');
}

export interface SelectionSummaryStats {
  count: number;
  numericCount: number;
  sum: number;
  avg: number;
  min: number;
  max: number;
}

export function computeSelectionStats(values: Array<number | string | null | undefined>): SelectionSummaryStats {
  const nums: number[] = [];
  for (const v of values) {
    if (typeof v === 'number' && Number.isFinite(v)) {
      nums.push(v);
    } else if (typeof v === 'string' && v.trim() !== '') {
      const n = Number(v.replace(/[,$\s%]/g, ''));
      if (Number.isFinite(n)) nums.push(n);
    }
  }
  if (nums.length === 0) {
    return { count: values.length, numericCount: 0, sum: 0, avg: 0, min: 0, max: 0 };
  }
  let sum = 0;
  let min = nums[0];
  let max = nums[0];
  for (const n of nums) {
    sum += n;
    if (n < min) min = n;
    if (n > max) max = n;
  }
  return {
    count: values.length,
    numericCount: nums.length,
    sum: Number(sum.toFixed(2)),
    avg: Number((sum / nums.length).toFixed(2)),
    min: Number(min.toFixed(2)),
    max: Number(max.toFixed(2)),
  };
}

/**
 * Resolves the live current value of a cell from live draft + base data maps
 * so the Bottom Status Bar (SUM, AVG, MIN, MAX, COUNT) NEVER shows stale values
 * after editing, clearing (0), cutting, pasting, or undoing.
 */
export function resolveLiveCellNumericOrString(
  target: UniversalCellTarget | undefined,
  fallbackValue: string | number,
  draft: SpreadsheetDraftState,
  liveDeliveryMap?: Map<string, number>,
): string | number {
  if (!target) return fallbackValue;
  if (target.isCustom && target.sheetKey) {
    const v = draft.customFieldDrafts[`${target.sheetKey}:${target.rowId}`]?.[target.field];
    return v !== undefined ? v : fallbackValue;
  }
  if (target.sheet === 'daily_log') {
    const key = `${target.rowId}|${target.isoDate || target.field}`;
    if (draft.cellDrafts[key] !== undefined) return draft.cellDrafts[key];
    if (liveDeliveryMap?.has(key)) return liveDeliveryMap.get(key) ?? 0;
    return fallbackValue;
  }
  if (target.sheet === 'budget' || target.sheet === 'beneficiaries') {
    if (target.rowId.startsWith('new-')) {
      const add = draft.pendingAdds.find((a) => a.tempId === target.rowId);
      const val = add?.data[target.field];
      return typeof val === 'number' || typeof val === 'string' ? val : fallbackValue;
    }
    const patch = draft.facDrafts[Number(target.rowId)] as Record<string, unknown> | undefined;
    const val = patch?.[target.field];
    return typeof val === 'number' || typeof val === 'string' ? val : fallbackValue;
  }
  if (target.sheet === 'rate_card') {
    const patch = draft.subRateDrafts[Number(target.rowId)] as Record<string, unknown> | undefined;
    const val = patch?.[target.field];
    return typeof val === 'number' || typeof val === 'string' ? val : fallbackValue;
  }
  if (target.sheet === 'waybills') {
    const patch = draft.waybillDrafts[target.rowId] as Record<string, unknown> | undefined;
    const val = patch?.[target.field];
    return typeof val === 'number' || typeof val === 'string' ? val : fallbackValue;
  }
  if (target.sheet === 'sources') {
    const patch = draft.waterSourceDrafts[target.rowId] as Record<string, unknown> | undefined;
    const val = patch?.[target.field];
    return typeof val === 'number' || typeof val === 'string' ? val : fallbackValue;
  }
  return fallbackValue;
}

/**
 * Wraps an async save/mutation with a hard AbortController timeout and guaranteed
 * finally cleanup so `isSaving` can NEVER remain stuck indefinitely.
 */
export async function executeWithAbortTimeout<T>(
  task: (signal: AbortSignal) => Promise<T>,
  opts: {
    timeoutMs?: number;
    onStart?: () => void;
    onFinally?: () => void;
    externalController?: AbortController;
  } = {},
): Promise<T> {
  const timeoutMs = opts.timeoutMs ?? 20000;
  const controller = opts.externalController ?? new AbortController();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let timedOut = false;
  opts.onStart?.();
  try {
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
        reject(new Error(`Request timed out after ${Math.round(timeoutMs / 1000)}s. You can retry safely.`));
      }, timeoutMs);
    });
    return await Promise.race([task(controller.signal), timeoutPromise]);
  } catch (err) {
    if (timedOut) {
      throw new Error(`Request timed out after ${Math.round(timeoutMs / 1000)}s. You can retry safely.`);
    }
    if (controller.signal.aborted) {
      throw new Error('Save operation was cancelled.');
    }
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
    opts.onFinally?.();
  }
}
