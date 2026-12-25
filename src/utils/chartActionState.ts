/**
 * Pure state machine and bidi-safe text sanitizer for `ChartActionShell`.
 * Kept React-free so unit tests run directly under `npx tsx --test`.
 */

export type ChartTypeOption = 'bar' | 'line' | 'area';
export type ChartMetricUnit = 'm3' | 'L' | 'USD';

export interface ChartShellState {
  isEditing: boolean;
  dirtyCount: number;
  isMutating: boolean;
  changeMenuOpen: boolean;
  inspectorOpen: boolean;
  selectedPointKey: string | null;
  chartType: ChartTypeOption;
  metricUnit: ChartMetricUnit;
  showDeleted: boolean;
  bannerText: string | null;
  bannerTone: 'info' | 'warning' | 'error';
  guardBlockedAction: string | null;
}

export type ChartShellAction =
  | { type: 'TOGGLE_EDIT'; canEdit: boolean }
  | { type: 'SET_DIRTY_COUNT'; count: number }
  | { type: 'SET_MUTATING'; mutating: boolean }
  | { type: 'TOGGLE_CHANGE_MENU' }
  | { type: 'SELECT_POINT'; key: string | null }
  | { type: 'CHANGE_CHART_TYPE'; chartType: ChartTypeOption }
  | { type: 'CHANGE_METRIC_UNIT'; metricUnit: ChartMetricUnit }
  | { type: 'REQUEST_RESET_SCOPE'; force?: boolean }
  | { type: 'TOGGLE_SHOW_DELETED' }
  | { type: 'SAVE_SUCCESS'; message?: string }
  | { type: 'CANCEL_EDITS' }
  | { type: 'DISMISS_ALL' }
  | { type: 'ESCAPE_PRESSED' }
  | { type: 'SET_BANNER'; text: string | null; tone?: 'info' | 'warning' | 'error' };

/**
 * Strips leading/trailing ASCII & Arabic period/punctuation bidi artifacts so
 * RTL/LTR chart banners and empty-state notices never render `.Message` or `Message.`.
 */
export function sanitizeBidiText(raw: string | null | undefined): string {
  if (!raw) return '';
  return raw
    .trim()
    .replace(/^[\u200E\u200F\u202A-\u202E.\u06D4]+/, '')
    .replace(/[\u200E\u200F\u202A-\u202E.\u06D4]+$/, '')
    .trim();
}

export function createInitialChartShellState(
  overrides?: Partial<ChartShellState>,
): ChartShellState {
  return {
    isEditing: false,
    dirtyCount: 0,
    isMutating: false,
    changeMenuOpen: false,
    inspectorOpen: false,
    selectedPointKey: null,
    chartType: 'bar',
    metricUnit: 'm3',
    showDeleted: false,
    bannerText: null,
    bannerTone: 'info',
    guardBlockedAction: null,
    ...overrides,
  };
}

export function reduceChartShellState(
  state: ChartShellState,
  action: ChartShellAction,
): ChartShellState {
  switch (action.type) {
    case 'TOGGLE_EDIT': {
      if (!action.canEdit || state.isMutating) return state;
      const nextEditing = !state.isEditing;
      return {
        ...state,
        isEditing: nextEditing,
        changeMenuOpen: false,
        guardBlockedAction: null,
      };
    }
    case 'SET_DIRTY_COUNT': {
      const next = Math.max(0, Math.floor(action.count));
      return {
        ...state,
        dirtyCount: next,
        guardBlockedAction: next === 0 ? null : state.guardBlockedAction,
      };
    }
    case 'SET_MUTATING':
      return {
        ...state,
        isMutating: action.mutating,
      };
    case 'TOGGLE_CHANGE_MENU': {
      if (state.isMutating) return state;
      return {
        ...state,
        changeMenuOpen: !state.changeMenuOpen,
      };
    }
    case 'SELECT_POINT': {
      if (state.isMutating) return state;
      return {
        ...state,
        selectedPointKey: action.key,
        inspectorOpen: action.key !== null,
        changeMenuOpen: false,
      };
    }
    case 'CHANGE_CHART_TYPE': {
      if (state.isMutating) return state;
      return {
        ...state,
        chartType: action.chartType,
        changeMenuOpen: false,
      };
    }
    case 'CHANGE_METRIC_UNIT': {
      if (state.isMutating) return state;
      return {
        ...state,
        metricUnit: action.metricUnit,
        changeMenuOpen: false,
      };
    }
    case 'REQUEST_RESET_SCOPE': {
      if (state.isMutating) return state;
      if (state.dirtyCount > 0 && !action.force) {
        return {
          ...state,
          guardBlockedAction: 'reset_scope',
          bannerText: sanitizeBidiText(
            'You have unsaved edits on this chart — save or cancel them before switching scope',
          ),
          bannerTone: 'warning',
        };
      }
      return {
        ...state,
        dirtyCount: 0,
        isEditing: false,
        changeMenuOpen: false,
        selectedPointKey: null,
        inspectorOpen: false,
        guardBlockedAction: null,
        bannerText: null,
      };
    }
    case 'TOGGLE_SHOW_DELETED': {
      if (state.isMutating) return state;
      return {
        ...state,
        showDeleted: !state.showDeleted,
      };
    }
    case 'SAVE_SUCCESS':
      return {
        ...state,
        dirtyCount: 0,
        isEditing: false,
        isMutating: false,
        guardBlockedAction: null,
        bannerText: action.message ? sanitizeBidiText(action.message) : null,
        bannerTone: 'info',
      };
    case 'CANCEL_EDITS': {
      if (state.isMutating) return state;
      return {
        ...state,
        dirtyCount: 0,
        isEditing: false,
        guardBlockedAction: null,
        bannerText: null,
      };
    }
    case 'DISMISS_ALL': {
      if (state.isMutating) return state;
      return {
        ...state,
        changeMenuOpen: false,
        inspectorOpen: false,
        selectedPointKey: null,
        bannerText: null,
        guardBlockedAction: null,
      };
    }
    case 'ESCAPE_PRESSED': {
      // Locked strictly while a mutation is actively in-flight
      if (state.isMutating) return state;
      if (state.changeMenuOpen) {
        return { ...state, changeMenuOpen: false };
      }
      if (state.inspectorOpen || state.selectedPointKey !== null) {
        return { ...state, inspectorOpen: false, selectedPointKey: null };
      }
      if (state.bannerText !== null) {
        return { ...state, bannerText: null, guardBlockedAction: null };
      }
      return state;
    }
    case 'SET_BANNER':
      return {
        ...state,
        bannerText: action.text ? sanitizeBidiText(action.text) : null,
        bannerTone: action.tone ?? 'info',
      };
    default:
      return state;
  }
}
