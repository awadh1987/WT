import assert from 'node:assert/strict';
import test from 'node:test';
import { HealthFacility } from '../types/erp';
import {
  applyFillDownToDraft,
  applyFindAndReplaceToDraft,
  applyTsvPasteToDraft,
  computeSelectionStats,
  countDirtyDraftOperations,
  createInitialHistory,
  pushSpreadsheetDraft,
  redoSpreadsheetHistory,
  resetSpreadsheetHistory,
  undoSpreadsheetHistory,
} from './spreadsheetEngine';
import {
  WorkspaceSyncEvent,
  notifyWorkspaceMutated,
  resetWorkspaceSyncForTests,
  subscribeWorkspaceSync,
} from './workspaceSync';

const SAMPLE_FACILITIES: HealthFacility[] = [
  {
    id: 1,
    name: 'Al-Sadaqa Hospital',
    hubFo: 'Aden FO',
    destination: 'Aden',
    ltaRateId: 1,
    monthlyLiters: 100000,
    durationMonths: 3,
    kmAsphalt: 12,
    kmNonAsphalt: 2,
    kmPumpy: 0,
    isActive: true,
  },
  {
    id: 2,
    name: 'Zinjibar Hospital',
    hubFo: 'Aden FO',
    destination: 'Abyan',
    ltaRateId: 2,
    monthlyLiters: 80000,
    durationMonths: 2,
    kmAsphalt: 8,
    kmNonAsphalt: 0,
    kmPumpy: 1,
    isActive: true,
  },
];

test('workspaceSync delivers typed domain events, cleans up on unsubscribe, and isolates errors', () => {
  resetWorkspaceSyncForTests();
  const received: WorkspaceSyncEvent[] = [];

  const unsub1 = subscribeWorkspaceSync((ev) => {
    received.push(ev);
  });
  const unsubBad = subscribeWorkspaceSync(() => {
    throw new Error('boom');
  });

  const evt = notifyWorkspaceMutated(['facilities', 'budget_lines'], 'UnitTest');
  assert.equal(received.length, 1);
  assert.equal(received[0].id, evt.id);
  assert.deepEqual(received[0].domains, ['facilities', 'budget_lines']);
  assert.equal(received[0].source, 'UnitTest');

  unsub1();
  unsubBad();
  notifyWorkspaceMutated(['all'], 'AfterUnsub');
  assert.equal(received.length, 1);
});

test('spreadsheetEngine supports multi-step Undo/Redo and counts pending soft-deletes & restores in dirty count', () => {
  let hist = createInitialHistory();
  assert.equal(countDirtyDraftOperations(hist.present), 0);

  // Step 1: Edit cell
  hist = pushSpreadsheetDraft(hist, (cur) => ({
    ...cur,
    facDrafts: { ...cur.facDrafts, 1: { monthlyLiters: 150000 } },
  }));
  assert.equal(countDirtyDraftOperations(hist.present), 1);

  // Step 2: Soft-delete row 2 -> dirty count increments to 2
  hist = pushSpreadsheetDraft(hist, (cur) => ({
    ...cur,
    pendingSoftDeletes: [...cur.pendingSoftDeletes, 2],
  }));
  assert.equal(countDirtyDraftOperations(hist.present), 2);
  assert.deepEqual(hist.present.pendingSoftDeletes, [2]);

  // Undo restores row 2 from pendingSoftDeletes
  hist = undoSpreadsheetHistory(hist);
  assert.equal(countDirtyDraftOperations(hist.present), 1);
  assert.deepEqual(hist.present.pendingSoftDeletes, []);

  // Redo re-stages soft-delete
  hist = redoSpreadsheetHistory(hist);
  assert.equal(countDirtyDraftOperations(hist.present), 2);
  assert.deepEqual(hist.present.pendingSoftDeletes, [2]);

  // Reset clears everything cleanly
  hist = resetSpreadsheetHistory();
  assert.equal(countDirtyDraftOperations(hist.present), 0);
  assert.equal(hist.past.length, 0);
  assert.equal(hist.future.length, 0);
});

test('spreadsheetEngine Fill Down, TSV Paste (RBAC-aware), Find & Replace, and Selection Stats work accurately', () => {
  const base = createInitialHistory().present;

  // Fill Down with vendor permission copies liters, duration, and km fields
  const filled = applyFillDownToDraft(base, SAMPLE_FACILITIES, [1, 2], true);
  assert.equal(filled.facDrafts[2]?.monthlyLiters, 100000);
  assert.equal(filled.facDrafts[2]?.durationMonths, 3);
  assert.equal(filled.facDrafts[2]?.kmAsphalt, 12);

  // TSV Paste without vendor permission updates client fields only (ignores km columns)
  const pasted = applyTsvPasteToDraft(
    base,
    SAMPLE_FACILITIES,
    0,
    'monthlyLiters',
    '120000\t4\t99\t88\t77\n90000\t6\t55\t44\t33',
    { canEditClient: true, canEditVendor: false },
  );
  assert.equal(pasted.facDrafts[1]?.monthlyLiters, 120000);
  assert.equal(pasted.facDrafts[1]?.durationMonths, 4);
  assert.equal(pasted.facDrafts[1]?.kmAsphalt, undefined);
  assert.equal(pasted.facDrafts[2]?.monthlyLiters, 90000);
  assert.equal(pasted.facDrafts[2]?.durationMonths, 6);

  // Find & Replace updates matching facility names
  const replaced = applyFindAndReplaceToDraft(base, SAMPLE_FACILITIES, 'Hospital', 'Medical Center');
  assert.equal(replaced.replacements, 2);
  assert.equal(replaced.draft.facDrafts[1]?.name, 'Al-Sadaqa Medical Center');
  assert.equal(replaced.draft.facDrafts[2]?.name, 'Zinjibar Medical Center');

  // Selection Stats (SUM / AVG / MIN / MAX / COUNT)
  const stats = computeSelectionStats([100, 200, 300, 'not-a-number', null]);
  assert.equal(stats.count, 5);
  assert.equal(stats.numericCount, 3);
  assert.equal(stats.sum, 600);
  assert.equal(stats.avg, 200);
  assert.equal(stats.min, 100);
  assert.equal(stats.max, 300);
});
