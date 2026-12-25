import assert from 'node:assert/strict';
import test from 'node:test';
import { HealthFacility } from '../types/erp';
import {
  SheetEditPermissions,
  WorkbookCellLock,
  applyClearCellsToDraft,
  applyFillDownColumnToDraft,
  applyFillDownToDraft,
  applyFindAndReplaceToDraft,
  applyReplaceMatchesToDraft,
  applySetCellValueToDraft,
  applyTsvPasteToDailyLog,
  applyTsvPasteToDraft,
  applyTsvPasteToRateCard,
  applyTsvPasteToWaterSources,
  applyTsvPasteToWaybills,
  computeSelectionStats,
  countDirtyDraftOperations,
  createInitialHistory,
  executeWithAbortTimeout,
  findMatchingCells,
  findWorkbookLock,
  isTargetLocked,
  parseTsvToNewRows,
  pushSpreadsheetDraft,
  redoSpreadsheetHistory,
  resetSpreadsheetHistory,
  resolveLiveCellNumericOrString,
  serializeSelectionToTsv,
  undoSpreadsheetHistory,
} from './spreadsheetEngine';
import {
  WorkspaceSyncEvent,
  notifyWorkspaceMutated,
  resetWorkspaceSyncForTests,
  subscribeWorkspaceSync,
} from './workspaceSync';

const ADMIN_PERMS: SheetEditPermissions = {
  canEditClient: true,
  canEditVendor: true,
  canEditDaily: true,
  canEditWaybill: true,
  canEditSource: true,
};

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

test('spreadsheetEngine supports multi-step Undo/Redo, Discard, and dirtyCount across ALL 6 editable sheets + custom fields + staged adds/deletes', () => {
  let hist = createInitialHistory();
  assert.equal(countDirtyDraftOperations(hist.present), 0);

  // 1. Budget Breakdown edit
  hist = pushSpreadsheetDraft(hist, (cur) =>
    applySetCellValueToDraft(cur, { sheet: 'budget', rowId: '1', field: 'monthlyLiters' }, '150000', ADMIN_PERMS),
  );
  assert.equal(countDirtyDraftOperations(hist.present), 1);

  // 2. Daily Delivery Log 365 edit
  hist = pushSpreadsheetDraft(hist, (cur) =>
    applySetCellValueToDraft(cur, { sheet: 'daily_log', rowId: '1', field: '2026-12-05', isoDate: '2026-12-05' }, '25000', ADMIN_PERMS),
  );
  assert.equal(countDirtyDraftOperations(hist.present), 2);

  // 3. Subcontractor Rate Card edit
  hist = pushSpreadsheetDraft(hist, (cur) =>
    applySetCellValueToDraft(cur, { sheet: 'rate_card', rowId: '10', field: 'waterCostM3' }, '0.95', ADMIN_PERMS),
  );
  assert.equal(countDirtyDraftOperations(hist.present), 3);

  // 4. Waybill & Trip Log edit
  hist = pushSpreadsheetDraft(hist, (cur) =>
    applySetCellValueToDraft(cur, { sheet: 'waybills', rowId: '55', field: 'qtyLiters' }, '12000', ADMIN_PERMS),
  );
  assert.equal(countDirtyDraftOperations(hist.present), 4);

  // 5. Water Sources edit
  hist = pushSpreadsheetDraft(hist, (cur) =>
    applySetCellValueToDraft(cur, { sheet: 'sources', rowId: 'ws-uuid-1', field: 'dailyCapacityM3' }, '600', ADMIN_PERMS),
  );
  assert.equal(countDirtyDraftOperations(hist.present), 5);

  // 6. Custom JSONB column edit
  hist = pushSpreadsheetDraft(hist, (cur) =>
    applySetCellValueToDraft(
      cur,
      { sheet: 'budget', rowId: '1', field: 'grant_code', isCustom: true, sheetKey: 'budget_breakdown' },
      'WHO-2026',
      ADMIN_PERMS,
    ),
  );
  assert.equal(countDirtyDraftOperations(hist.present), 6);

  // 7. Staged Add Row + Soft-Delete
  hist = pushSpreadsheetDraft(hist, (cur) => ({
    ...cur,
    pendingAdds: [
      ...cur.pendingAdds,
      { tempId: 'new-budget-1', sheet: 'budget', data: { name: 'Staged Clinic', monthlyLiters: 50000 } },
    ],
    pendingSoftDeletes: [...cur.pendingSoftDeletes, 2],
  }));
  assert.equal(countDirtyDraftOperations(hist.present), 8);

  // Undo reverts staged add + delete
  hist = undoSpreadsheetHistory(hist);
  assert.equal(countDirtyDraftOperations(hist.present), 6);
  assert.equal(hist.present.pendingAdds.length, 0);
  assert.deepEqual(hist.present.pendingSoftDeletes, []);

  // Redo restores staged add + delete
  hist = redoSpreadsheetHistory(hist);
  assert.equal(countDirtyDraftOperations(hist.present), 8);

  // Discard resets dirtyCount cleanly to 0
  hist = resetSpreadsheetHistory();
  assert.equal(countDirtyDraftOperations(hist.present), 0);
  assert.equal(hist.past.length, 0);
  assert.equal(hist.future.length, 0);
});

test('spreadsheetEngine Cut/Clear resets editable cells cleanly and NEVER clears locked/read-only cells', () => {
  let draft = createInitialHistory().present;
  draft = applySetCellValueToDraft(draft, { sheet: 'daily_log', rowId: '1', field: '2026-12-01', isoDate: '2026-12-01' }, '30000', ADMIN_PERMS);
  draft = applySetCellValueToDraft(draft, { sheet: 'budget', rowId: '1', field: 'name' }, 'Aden Clinic', ADMIN_PERMS);
  draft = applySetCellValueToDraft(draft, { sheet: 'budget', rowId: '1', field: 'durationMonths' }, '6', ADMIN_PERMS);

  // Clear daily_log -> 0, text -> '', durationMonths -> 1, readOnly -> ignored!
  const cleared = applyClearCellsToDraft(
    draft,
    [
      { sheet: 'daily_log', rowId: '1', field: '2026-12-01', isoDate: '2026-12-01' },
      { sheet: 'budget', rowId: '1', field: 'name' },
      { sheet: 'budget', rowId: '1', field: 'durationMonths' },
      { sheet: 'budget', rowId: '1', field: 'kmAsphalt', readOnly: true },
    ],
    ADMIN_PERMS,
  );
  assert.equal(cleared.cellDrafts['1|2026-12-01'], 0);
  assert.equal(cleared.facDrafts[1]?.name, '');
  assert.equal(cleared.facDrafts[1]?.durationMonths, 1);
  assert.equal(cleared.facDrafts[1]?.kmAsphalt, undefined);
});

test('spreadsheetEngine multi-cell TSV Paste, Copy TSV, Fill Down, Find & Replace, and Selection Stats work across ALL editable sheets', () => {
  const base = createInitialHistory().present;

  // 1. Copy TSV serialization
  assert.equal(
    serializeSelectionToTsv([
      ['10000', '20000'],
      ['15000', '0'],
    ]),
    '10000\t20000\n15000\t0',
  );

  // 2. Budget TSV Paste (Client-only RBAC ignores vendor km columns)
  const pastedBudget = applyTsvPasteToDraft(
    base,
    SAMPLE_FACILITIES,
    0,
    'monthlyLiters',
    '120000\t4\t99\t88\t77\n90000\t6\t55\t44\t33',
    { canEditClient: true, canEditVendor: false },
  );
  assert.equal(pastedBudget.facDrafts[1]?.monthlyLiters, 120000);
  assert.equal(pastedBudget.facDrafts[1]?.durationMonths, 4);
  assert.equal(pastedBudget.facDrafts[1]?.kmAsphalt, undefined);
  assert.equal(pastedBudget.facDrafts[2]?.monthlyLiters, 90000);

  // 3. Daily Delivery Log 365 multi-row × multi-date TSV Paste
  const pastedDaily = applyTsvPasteToDailyLog(
    base,
    [1, 2],
    ['2026-12-01', '2026-12-02', '2026-12-03'],
    0,
    0,
    '10000\t20000\n15000\t0',
    true,
  );
  assert.equal(pastedDaily.cellDrafts['1|2026-12-01'], 10000);
  assert.equal(pastedDaily.cellDrafts['1|2026-12-02'], 20000);
  assert.equal(pastedDaily.cellDrafts['2|2026-12-01'], 15000);
  assert.equal(pastedDaily.cellDrafts['2|2026-12-02'], 0);

  // 4. Rate Card TSV Paste
  const pastedRates = applyTsvPasteToRateCard(base, [{ id: 10 }, { id: 11 }], 0, 'waterCostM3', '0.80\t0.55\n0.90\t0.65', true);
  assert.equal(pastedRates.subRateDrafts[10]?.waterCostM3, 0.8);
  assert.equal(pastedRates.subRateDrafts[10]?.asphaltKmRate, 0.55);
  assert.equal(pastedRates.subRateDrafts[11]?.waterCostM3, 0.9);

  // 5. Waybill TSV Paste skips signed/locked rows!
  const pastedWb = applyTsvPasteToWaybills(
    base,
    [
      { id: 101, podSigned: false },
      { id: 102, podSigned: true },
    ],
    0,
    'truckPlate',
    'ADN-101\tAli\t18000\nADN-999\tBlocked\t99999',
    true,
  );
  assert.equal(pastedWb.waybillDrafts['101']?.truckPlate, 'ADN-101');
  assert.equal(pastedWb.waybillDrafts['101']?.qtyLiters, 18000);
  assert.equal(pastedWb.waybillDrafts['102'], undefined);

  // 6. Water Sources TSV Paste respects admin-only costPerM3Usd!
  const pastedWs = applyTsvPasteToWaterSources(
    base,
    [{ id: 'ws-1' }],
    0,
    'dailyCapacityM3',
    '450\t2.50',
    { canEditSource: true, canEditVendor: false },
  );
  assert.equal(pastedWs.waterSourceDrafts['ws-1']?.dailyCapacityM3, 450);
  assert.equal(pastedWs.waterSourceDrafts['ws-1']?.costPerM3Usd, undefined);

  // 7. Column-aware Fill Down on Daily Delivery Log & Budget Breakdown
  const filledDaily = applyFillDownColumnToDraft(
    base,
    { sheet: 'daily_log', rowId: '1', field: '2026-12-10', isoDate: '2026-12-10' },
    '22000',
    ['2', '3'],
    ADMIN_PERMS,
  );
  assert.equal(filledDaily.cellDrafts['2|2026-12-10'], 22000);
  assert.equal(filledDaily.cellDrafts['3|2026-12-10'], 22000);

  const filledBudget = applyFillDownToDraft(base, SAMPLE_FACILITIES, [1, 2], true);
  assert.equal(filledBudget.facDrafts[2]?.monthlyLiters, 100000);
  assert.equal(filledBudget.facDrafts[2]?.kmAsphalt, 12);

  // 8. Find & Replace (single match & replace all + backward-compat helper)
  const cells = [
    { address: 'B7', value: 'Al-Sadaqa Hospital', target: { sheet: 'budget' as const, rowId: '1', field: 'name' } },
    { address: 'B8', value: 'Zinjibar Hospital', target: { sheet: 'budget' as const, rowId: '2', field: 'name' } },
  ];
  const matches = findMatchingCells(cells, 'Hospital');
  assert.equal(matches.length, 2);
  const singleRep = applyReplaceMatchesToDraft(base, matches, 'Hospital', 'Clinic', ADMIN_PERMS, 0);
  assert.equal(singleRep.replacements, 1);
  assert.equal(singleRep.draft.facDrafts[1]?.name, 'Al-Sadaqa Clinic');
  assert.equal(singleRep.draft.facDrafts[2], undefined);

  const allRep = applyFindAndReplaceToDraft(base, SAMPLE_FACILITIES, 'Hospital', 'Medical Center');
  assert.equal(allRep.replacements, 2);
  assert.equal(allRep.draft.facDrafts[2]?.name, 'Zinjibar Medical Center');

  // 9. Filtered/Sorted row-ID integrity: reversed sort order still writes to exact row ID!
  const reversed = [SAMPLE_FACILITIES[1], SAMPLE_FACILITIES[0]];
  const pastedSorted = applyTsvPasteToDraft(base, reversed, 0, 'monthlyLiters', '77000', { canEditClient: true, canEditVendor: true });
  assert.equal(pastedSorted.facDrafts[2]?.monthlyLiters, 77000);
  assert.equal(pastedSorted.facDrafts[1], undefined);

  // 10. Selection Stats (SUM / AVG / MIN / MAX / COUNT)
  const stats = computeSelectionStats([100, 200, 300, 'not-a-number', null]);
  assert.equal(stats.count, 5);
  assert.equal(stats.numericCount, 3);
  assert.equal(stats.sum, 600);
  assert.equal(stats.avg, 200);
  assert.equal(stats.min, 100);
  assert.equal(stats.max, 300);
});

test('resolveLiveCellNumericOrString recomputes bottom status bar stats immediately on clear/edit (never stale)', () => {
  const target = { sheet: 'daily_log' as const, rowId: '1', field: '2026-12-10', isoDate: '2026-12-10' };
  const liveMap = new Map<string, number>([['1|2026-12-10', 126310]]);
  let draft = createInitialHistory().present;

  // Before clear -> live stats reflect 126,310
  const beforeVal = resolveLiveCellNumericOrString(target, 126310, draft, liveMap);
  assert.equal(computeSelectionStats([beforeVal]).sum, 126310);

  // After clear (sets cellDrafts to 0) -> stats immediately drop to 0 (NEVER stale 126,310!)
  draft = applyClearCellsToDraft(draft, [target], ADMIN_PERMS);
  const afterClearVal = resolveLiveCellNumericOrString(target, 126310, draft, liveMap);
  assert.equal(afterClearVal, 0);
  const statsAfter = computeSelectionStats([afterClearVal]);
  assert.equal(statsAfter.sum, 0);
  assert.equal(statsAfter.avg, 0);
  assert.equal(statsAfter.min, 0);
  assert.equal(statsAfter.max, 0);
  assert.equal(statsAfter.numericCount, 1);
});

test('executeWithAbortTimeout resets isSaving via finally on timeout, error, and manual cancel', async () => {
  let saving = false;

  // 1. Timeout triggers abort + guaranteed finally reset
  await assert.rejects(
    executeWithAbortTimeout(
      (signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('aborted')));
        }),
      {
        timeoutMs: 30,
        onStart: () => {
          saving = true;
        },
        onFinally: () => {
          saving = false;
        },
      },
    ),
    /timed out/i,
  );
  assert.equal(saving, false, 'isSaving must ALWAYS reset after timeout');

  // 2. Manual cancel triggers clean reset
  const ctrl = new AbortController();
  setTimeout(() => ctrl.abort(), 10);
  await assert.rejects(
    executeWithAbortTimeout(
      (signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('cancelled')));
        }),
      {
        timeoutMs: 5000,
        externalController: ctrl,
        onStart: () => {
          saving = true;
        },
        onFinally: () => {
          saving = false;
        },
      },
    ),
    /cancelled/i,
  );
  assert.equal(saving, false, 'isSaving must ALWAYS reset after manual cancel');
});

test('spreadsheetEngine lock guards block edit, clear, paste, fill-down, and find/replace on locked cells/rows/columns/sheets', () => {
  const locks: WorkbookCellLock[] = [
    {
      id: 'lck-cell-1',
      sheet_key: 'budget_breakdown',
      lock_scope: 'cell',
      row_id: '1',
      col_key: 'monthly_liters',
      reason: 'Approved budget freeze',
      locked_by: 'admin@wac.ye',
      locked_at: '2026-12-25T10:00:00Z',
    },
    {
      id: 'lck-row-2',
      sheet_key: 'budget_breakdown',
      lock_scope: 'row',
      row_id: '2',
      col_key: '',
      reason: 'Row signed off',
      locked_by: 'admin@wac.ye',
      locked_at: '2026-12-25T10:00:00Z',
    },
    {
      id: 'lck-col-rc',
      sheet_key: 'subcontractor_rate_card',
      lock_scope: 'column',
      row_id: '',
      col_key: 'water_rate_usd_m3',
      reason: 'Water tariff fixed',
      locked_by: 'admin@wac.ye',
      locked_at: '2026-12-25T10:00:00Z',
    },
    {
      id: 'lck-sheet-dl',
      sheet_key: 'daily_delivery_log',
      lock_scope: 'sheet',
      row_id: '',
      col_key: '',
      reason: 'Audit freeze',
      locked_by: 'admin@wac.ye',
      locked_at: '2026-12-25T10:00:00Z',
    },
  ];

  // Lock matching across aliases (monthlyLiters <-> monthly_liters, waterCostM3 <-> water_rate_usd_m3)
  assert.equal(findWorkbookLock(locks, { sheet: 'budget', rowId: '1', colKey: 'monthlyLiters' })?.id, 'lck-cell-1');
  assert.equal(findWorkbookLock(locks, { sheet: 'budget', rowId: '1', colKey: 'kmAsphalt' }), null);
  assert.equal(findWorkbookLock(locks, { sheet: 'budget', rowId: '2', colKey: 'kmAsphalt' })?.id, 'lck-row-2');
  assert.equal(findWorkbookLock(locks, { sheet: 'rate_card', rowId: '99', colKey: 'waterCostM3' })?.id, 'lck-col-rc');
  assert.equal(isTargetLocked(locks, { sheet: 'daily_log', rowId: '1', field: '2026-12-01', isoDate: '2026-12-01' })?.id, 'lck-sheet-dl');

  const base = createInitialHistory().present;

  // 1. Direct cell edit blocked on locked cell, allowed on unlocked sibling cell
  const blockedEdit = applySetCellValueToDraft(base, { sheet: 'budget', rowId: '1', field: 'monthlyLiters' }, '999000', ADMIN_PERMS, locks);
  assert.equal(blockedEdit.facDrafts[1], undefined);
  const okEdit = applySetCellValueToDraft(base, { sheet: 'budget', rowId: '1', field: 'kmAsphalt' }, '15', ADMIN_PERMS, locks);
  assert.equal(okEdit.facDrafts[1]?.kmAsphalt, 15);

  // 2. Clear blocked on locked cell & locked row
  const blockedClear = applyClearCellsToDraft(
    base,
    [
      { sheet: 'budget', rowId: '1', field: 'monthlyLiters' },
      { sheet: 'budget', rowId: '2', field: 'kmAsphalt' },
    ],
    ADMIN_PERMS,
    locks,
  );
  assert.equal(blockedClear.facDrafts[1], undefined);
  assert.equal(blockedClear.facDrafts[2], undefined);

  // 3. Fill Down skips locked row 2 while updating unlocked row 3
  const filled = applyFillDownColumnToDraft(
    base,
    { sheet: 'budget', rowId: '1', field: 'kmAsphalt' },
    '18',
    ['2', '3'],
    ADMIN_PERMS,
    locks,
  );
  assert.equal(filled.facDrafts[2], undefined, 'Locked row 2 must not be modified by Fill Down');
  assert.equal(filled.facDrafts[3]?.kmAsphalt, 18, 'Unlocked row 3 should receive Fill Down');

  // 4. TSV Paste skips locked cells/rows/columns/sheets cleanly
  const pastedBudget = applyTsvPasteToDraft(base, SAMPLE_FACILITIES, 0, 'monthlyLiters', '250000\t5\n300000\t6', {
    canEditClient: true,
    canEditVendor: true,
    locks,
  });
  assert.equal(pastedBudget.facDrafts[1]?.monthlyLiters, undefined, 'Locked cell monthlyLiters must be skipped');
  assert.equal(pastedBudget.facDrafts[1]?.durationMonths, 5, 'Unlocked adjacent cell durationMonths should paste');
  assert.equal(pastedBudget.facDrafts[2], undefined, 'Locked row 2 must be completely skipped');

  const pastedDaily = applyTsvPasteToDailyLog(base, [1], ['2026-12-01'], 0, 0, '20000', true, locks);
  assert.equal(pastedDaily.cellDrafts['1|2026-12-01'], undefined, 'Locked sheet daily_log must block TSV paste');

  const pastedRc = applyTsvPasteToRateCard(base, [{ id: 10 }], 0, 'waterCostM3', '1.99\t0.77', true, locks);
  assert.equal(pastedRc.subRateDrafts[10]?.waterCostM3, undefined, 'Locked column waterCostM3 must be skipped');
  assert.equal(pastedRc.subRateDrafts[10]?.asphaltKmRate, 0.77, 'Unlocked column asphaltKmRate should paste');

  // 5. Find & Replace skips locked row 2
  const matches = [
    { address: 'B7', value: 'Al-Sadaqa Hospital', target: { sheet: 'budget' as const, rowId: '1', field: 'name' } },
    { address: 'B8', value: 'Zinjibar Hospital', target: { sheet: 'budget' as const, rowId: '2', field: 'name' } },
  ];
  const rep = applyReplaceMatchesToDraft(base, matches, 'Hospital', 'Center', ADMIN_PERMS, undefined, locks);
  assert.equal(rep.replacements, 1);
  assert.equal(rep.draft.facDrafts[1]?.name, 'Al-Sadaqa Center');
  assert.equal(rep.draft.facDrafts[2], undefined);

  // 6. parseTsvToNewRows builds customized rows cleanly across sheets
  const newBudgetRows = parseTsvToNewRows('budget', 'Custom Rural Clinic\t150000\t6\t14\t2\t0\nNew District Center\t80000\t3\t5\t0\t1', {
    clientId: 'cl-1',
  });
  assert.equal(newBudgetRows.length, 2);
  assert.equal(newBudgetRows[0].data.name, 'Custom Rural Clinic');
  assert.equal(newBudgetRows[0].data.monthlyLiters, 150000);
  assert.equal(newBudgetRows[1].data.name, 'New District Center');
  assert.equal(newBudgetRows[1].data.kmPumpy, 1);
});
