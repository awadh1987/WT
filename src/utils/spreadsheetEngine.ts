/**
 * Pure Spreadsheet Command Engine for WorkbookWorkspace:
 * - Multi-step Undo (Ctrl+Z) / Redo (Ctrl+Y) snapshot stack
 * - Cut / Copy / Paste (single value & multi-cell Excel/Sheets TSV block)
 * - Clear Cell(s), Fill Down, Find & Replace
 * - Live Selection Stats (SUM, AVG, MIN, MAX, COUNT)
 */

import { HealthFacility, SubcontractorRate } from '../types/erp';

export interface SpreadsheetDraftState {
  facDrafts: Record<number, Partial<HealthFacility>>;
  cellDrafts: Record<string, number>;
  subRateDrafts: Record<number, Partial<SubcontractorRate>>;
  pendingSoftDeletes: number[];
  pendingRestores: number[];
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
  pendingSoftDeletes: [],
  pendingRestores: [],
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
      Object.entries(s.facDrafts).map(([k, v]) => [Number(k), { ...v }]),
    ),
    cellDrafts: { ...s.cellDrafts },
    subRateDrafts: Object.fromEntries(
      Object.entries(s.subRateDrafts).map(([k, v]) => [Number(k), { ...v }]),
    ),
    pendingSoftDeletes: [...s.pendingSoftDeletes],
    pendingRestores: [...s.pendingRestores],
  };
}

export function countDirtyDraftOperations(s: SpreadsheetDraftState): number {
  return (
    Object.keys(s.facDrafts).length +
    Object.keys(s.cellDrafts).length +
    Object.keys(s.subRateDrafts).length +
    s.pendingSoftDeletes.length +
    s.pendingRestores.length
  );
}

export function pushSpreadsheetDraft(
  history: SpreadsheetHistoryState,
  updater: (cur: SpreadsheetDraftState) => SpreadsheetDraftState,
  maxDepth = 50,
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
  | 'name'
  | 'monthlyLiters'
  | 'durationMonths'
  | 'kmAsphalt'
  | 'kmNonAsphalt'
  | 'kmPumpy';

export const NUMERIC_BUDGET_FIELDS: EditableBudgetField[] = [
  'monthlyLiters',
  'durationMonths',
  'kmAsphalt',
  'kmNonAsphalt',
  'kmPumpy',
];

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

export function applyTsvPasteToDraft(
  draft: SpreadsheetDraftState,
  orderedRows: HealthFacility[],
  startRowIndex: number,
  startField: EditableBudgetField,
  tsvText: string,
  opts: { canEditClient: boolean; canEditVendor: boolean },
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
  const lines = tsvText.replace(/\r\n/g, '\n').trim().split('\n');
  lines.forEach((line, rOff) => {
    const target = orderedRows[startRowIndex + rOff];
    if (!target) return;
    const cells = line.split('\t');
    const patch: Partial<HealthFacility> = { ...(next.facDrafts[target.id] ?? {}) };
    let touched = false;
    cells.forEach((rawCell, cOff) => {
      const fld = fieldOrder[startColIdx + cOff];
      if (!fld) return;
      const isVendorField = fld === 'kmAsphalt' || fld === 'kmNonAsphalt' || fld === 'kmPumpy';
      if (isVendorField && !opts.canEditVendor) return;
      if (!isVendorField && !opts.canEditClient) return;

      if (fld === 'name') {
        const clean = rawCell.trim();
        if (clean) {
          patch.name = clean;
          touched = true;
        }
      } else {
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
