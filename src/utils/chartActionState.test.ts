import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  createInitialChartShellState,
  reduceChartShellState,
  sanitizeBidiText,
} from './chartActionState';
import { TRANSLATIONS } from '../i18n/translations';

test('sanitizeBidiText strips leading and trailing period/bidi artifacts cleanly', () => {
  assert.equal(
    sanitizeBidiText('.No delivery records match the current filter'),
    'No delivery records match the current filter',
  );
  assert.equal(
    sanitizeBidiText('No delivery records match the current filter.'),
    'No delivery records match the current filter',
  );
  assert.equal(
    sanitizeBidiText('\u200F.لا توجد سجلات توصيل تطابق التصفية الحالية.\u200E'),
    'لا توجد سجلات توصيل تطابق التصفية الحالية',
  );
  assert.equal(sanitizeBidiText(''), '');
});

test('reduceChartShellState enforces edit RBAC, dirty scope guard, cancel, and dismiss/escape locking', () => {
  let state = createInitialChartShellState();

  // Read-only role cannot toggle edit mode
  state = reduceChartShellState(state, { type: 'TOGGLE_EDIT', canEdit: false });
  assert.equal(state.isEditing, false);

  // Authorized role enters edit mode and accumulates dirty edits
  state = reduceChartShellState(state, { type: 'TOGGLE_EDIT', canEdit: true });
  assert.equal(state.isEditing, true);
  state = reduceChartShellState(state, { type: 'SET_DIRTY_COUNT', count: 3 });
  assert.equal(state.dirtyCount, 3);

  // Auto-reset guard blocks switching scope while dirty edits exist
  state = reduceChartShellState(state, { type: 'REQUEST_RESET_SCOPE' });
  assert.equal(state.guardBlockedAction, 'reset_scope');
  assert.equal(state.dirtyCount, 3);
  assert.ok(state.bannerText && !state.bannerText.endsWith('.'));

  // Open Change popover and Inspector drawer
  state = reduceChartShellState(state, { type: 'SELECT_POINT', key: '2026-02' });
  assert.equal(state.inspectorOpen, true);
  assert.equal(state.selectedPointKey, '2026-02');
  state = reduceChartShellState(state, { type: 'TOGGLE_CHANGE_MENU' });
  assert.equal(state.changeMenuOpen, true);

  // While a mutation is actively in-flight, Escape and Dismiss are strictly locked
  state = reduceChartShellState(state, { type: 'SET_MUTATING', mutating: true });
  const lockedState = reduceChartShellState(state, { type: 'ESCAPE_PRESSED' });
  assert.equal(lockedState.changeMenuOpen, true);
  assert.equal(lockedState.inspectorOpen, true);
  const lockedDismiss = reduceChartShellState(lockedState, { type: 'DISMISS_ALL' });
  assert.equal(lockedDismiss.inspectorOpen, true);

  // Once mutation completes, Escape closes popover -> inspector -> banner in priority order
  state = reduceChartShellState(state, { type: 'SET_MUTATING', mutating: false });
  state = reduceChartShellState(state, { type: 'ESCAPE_PRESSED' });
  assert.equal(state.changeMenuOpen, false);
  assert.equal(state.inspectorOpen, true);
  state = reduceChartShellState(state, { type: 'ESCAPE_PRESSED' });
  assert.equal(state.inspectorOpen, false);
  assert.equal(state.selectedPointKey, null);
  state = reduceChartShellState(state, { type: 'ESCAPE_PRESSED' });
  assert.equal(state.bannerText, null);

  // Cancel reverts unsaved dirty edits and exits edit mode
  state = reduceChartShellState(state, { type: 'CANCEL_EDITS' });
  assert.equal(state.dirtyCount, 0);
  assert.equal(state.isEditing, false);

  // Now scope reset succeeds cleanly
  state = reduceChartShellState(state, { type: 'REQUEST_RESET_SCOPE' });
  assert.equal(state.guardBlockedAction, null);
});

test('ChartActionShell is wired across ExecutiveDashboard, PeriodicReports, YearCalendar, and DeliveryMatrix365 with bilingual keys', () => {
  const srcRoot = path.resolve(import.meta.dirname, '..');
  const targets = [
    'components/ExecutiveDashboard.tsx',
    'components/PeriodicReports.tsx',
    'components/YearCalendar.tsx',
    'components/DeliveryMatrix365.tsx',
  ];

  for (const rel of targets) {
    const content = fs.readFileSync(path.join(srcRoot, rel), 'utf8');
    assert.match(content, /ChartActionShell/, `${rel} must wrap charts/matrices in ChartActionShell`);
    assert.match(content, /RowAmendModal/, `${rel} must wire audited Amend modal`);
    assert.match(content, /RowSoftDeleteModal/, `${rel} must wire Soft-Delete confirmation modal`);
    assert.match(content, /RowHistoryModal/, `${rel} must wire History drawer/modal`);
  }

  // Confirm no trailing-period bidi artifact remains on DeliveryMatrix365 empty state
  const matrixSrc = fs.readFileSync(path.join(srcRoot, 'components/DeliveryMatrix365.tsx'), 'utf8');
  assert.doesNotMatch(matrixSrc, /No delivery records match the current filter\./);

  // Confirm EN & AR chart.* translations exist and have no trailing ASCII period
  const requiredKeys = [
    'chart.edit',
    'chart.change',
    'chart.amend',
    'chart.delete',
    'chart.restore',
    'chart.save',
    'chart.cancel',
    'chart.dismiss',
    'chart.history',
    'chart.noMatchingDeliveries',
  ] as const;
  for (const k of requiredKeys) {
    assert.ok(TRANSLATIONS.en[k], `Missing EN key ${k}`);
    assert.ok(TRANSLATIONS.ar[k], `Missing AR key ${k}`);
    assert.ok(!TRANSLATIONS.en[k].endsWith('.'), `EN key ${k} must not end with trailing period`);
    assert.ok(!TRANSLATIONS.ar[k].endsWith('.'), `AR key ${k} must not end with trailing period`);
  }
});
