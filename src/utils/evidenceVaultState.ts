/**
 * Pure state reducer, RBAC doc-type allowlists, and completeness evaluator
 * for `EvidenceVaultPanel` and `AttachmentChipBar`.
 * Kept React-free so unit tests run directly under `npx tsx --test`.
 */

import { WtsPortalRole } from '../types/erp';
import { sanitizeBidiText } from './chartActionState';

export type DocumentEntityType =
  | 'waybill'
  | 'daily_delivery'
  | 'client_invoice'
  | 'subcontractor_invoice'
  | 'facility'
  | 'budget_line'
  | 'subcontractor_rate_line'
  | 'water_source'
  | 'beneficiary_receipt'
  | 'payment'
  | 'general';

export type DocumentDocType =
  | 'pod'
  | 'waybill'
  | 'client_invoice'
  | 'vendor_bill'
  | 'payment_certificate'
  | 'frc_slip'
  | 'lab_report'
  | 'tanker_hygiene'
  | 'receipt'
  | 'contract'
  | 'amendment_support'
  | 'other';

export type DocumentVerificationStatus = 'pending' | 'verified' | 'rejected';

export interface VaultDocument {
  id: string;
  entity_type: DocumentEntityType;
  entity_id: string;
  doc_type: DocumentDocType;
  title: string;
  file_name: string;
  mime_type: string;
  file_size_bytes: number;
  sha256_hash: string;
  version: number;
  supersedes_doc_id: string | null;
  verification_status: DocumentVerificationStatus;
  verified_by: string | null;
  verified_at: string | null;
  rejection_reason: string | null;
  uploaded_by_role: string;
  uploaded_by: string;
  deleted_at: string | null;
  deleted_by: string | null;
  delete_reason: string | null;
  created_at: string;
}

export interface DocumentCompletenessSummary {
  hasPod: boolean;
  hasVerifiedPod: boolean;
  hasFrcSlip: boolean;
  isComplete: boolean;
  warningCodes: Array<'missing_pod' | 'pending_pod' | 'missing_frc' | 'frc_out_of_spec'>;
}

export const ROLE_UPLOADABLE_DOC_TYPES: Record<WtsPortalRole, DocumentDocType[]> = {
  vendor_admin: [
    'pod',
    'waybill',
    'client_invoice',
    'vendor_bill',
    'payment_certificate',
    'frc_slip',
    'lab_report',
    'tanker_hygiene',
    'receipt',
    'contract',
    'amendment_support',
    'other',
  ],
  client_portal: [
    'pod',
    'waybill',
    'client_invoice',
    'frc_slip',
    'lab_report',
    'tanker_hygiene',
    'receipt',
    'contract',
    'amendment_support',
    'other',
  ],
  subcontractor_portal: [
    'pod',
    'waybill',
    'vendor_bill',
    'payment_certificate',
    'frc_slip',
    'tanker_hygiene',
    'receipt',
    'other',
  ],
  beneficiary_portal: ['pod', 'waybill', 'frc_slip', 'receipt', 'other'],
  water_source_portal: ['frc_slip', 'lab_report', 'tanker_hygiene', 'waybill', 'other'],
};

export const DOC_TYPE_LABELS: Record<DocumentDocType, { en: string; ar: string }> = {
  pod: { en: 'POD (Proof of Delivery)', ar: 'إثبات التسليم (POD)' },
  waybill: { en: 'Waybill / DN', ar: 'بوليصة الشحن' },
  client_invoice: { en: 'Client Invoice', ar: 'فاتورة العميل' },
  vendor_bill: { en: 'Vendor Bill', ar: 'فاتورة المقاول' },
  payment_certificate: { en: 'Payment Certificate', ar: 'شهادة الدفع' },
  frc_slip: { en: 'FRC Chlorine Slip', ar: 'قسيمة الكلور الحر (FRC)' },
  lab_report: { en: 'Water Lab Report', ar: 'تقرير المختبر' },
  tanker_hygiene: { en: 'Tanker Hygiene Checklist', ar: 'فحص نظافة الصهريج' },
  receipt: { en: 'Payment / Delivery Receipt', ar: 'إيصال استلام / دفع' },
  contract: { en: 'Contract / LTA', ar: 'عقد / اتفاقية' },
  amendment_support: { en: 'Amendment Support', ar: 'مستند دعم التعديل' },
  other: { en: 'Supporting Document', ar: 'مستند داعم' },
};

export function evaluateEvidenceCompleteness(
  docs: VaultDocument[],
  options?: {
    requirePod?: boolean;
    requireFrc?: boolean;
    frcOutOfSpecCount?: number;
    missingPodRecordCount?: number;
  },
): DocumentCompletenessSummary {
  const active = docs.filter((d) => !d.deleted_at);
  const hasPod = active.some((d) => d.doc_type === 'pod');
  const hasVerifiedPod = active.some(
    (d) => d.doc_type === 'pod' && d.verification_status === 'verified',
  );
  const hasFrcSlip = active.some((d) => d.doc_type === 'frc_slip');
  const warningCodes: DocumentCompletenessSummary['warningCodes'] = [];

  if (options?.requirePod) {
    if (!hasPod || (options.missingPodRecordCount ?? 0) > 0) {
      warningCodes.push('missing_pod');
    } else if (!hasVerifiedPod) {
      warningCodes.push('pending_pod');
    }
  }
  if (options?.requireFrc && !hasFrcSlip) {
    warningCodes.push('missing_frc');
  }
  if ((options?.frcOutOfSpecCount ?? 0) > 0) {
    warningCodes.push('frc_out_of_spec');
  }

  return {
    hasPod,
    hasVerifiedPod,
    hasFrcSlip,
    isComplete: warningCodes.length === 0,
    warningCodes,
  };
}

export type VaultActiveModal =
  | null
  | { kind: 'upload' }
  | { kind: 'preview'; docId: string }
  | { kind: 'replace'; docId: string }
  | { kind: 'verify'; docId: string; mode: 'verified' | 'rejected' }
  | { kind: 'delete'; docId: string };

export interface VaultUiState {
  activeModal: VaultActiveModal;
  isMutating: boolean;
  showDeleted: boolean;
  searchQuery: string;
  entityFilter: string;
  docTypeFilter: string;
  statusFilter: string;
  bannerText: string | null;
  bannerTone: 'info' | 'warning' | 'error';
}

export type VaultUiAction =
  | { type: 'OPEN_MODAL'; modal: Exclude<VaultActiveModal, null> }
  | { type: 'SET_MUTATING'; mutating: boolean }
  | { type: 'TOGGLE_SHOW_DELETED' }
  | { type: 'SET_SEARCH'; query: string }
  | { type: 'SET_ENTITY_FILTER'; entityType: string }
  | { type: 'SET_DOC_TYPE_FILTER'; docType: string }
  | { type: 'SET_STATUS_FILTER'; status: string }
  | { type: 'SET_BANNER'; text: string | null; tone?: 'info' | 'warning' | 'error' }
  | { type: 'DISMISS_MODAL' }
  | { type: 'ESCAPE_PRESSED' };

export function createInitialVaultUiState(
  overrides?: Partial<VaultUiState>,
): VaultUiState {
  return {
    activeModal: null,
    isMutating: false,
    showDeleted: false,
    searchQuery: '',
    entityFilter: 'all',
    docTypeFilter: 'all',
    statusFilter: 'all',
    bannerText: null,
    bannerTone: 'info',
    ...overrides,
  };
}

export function reduceVaultUiState(
  state: VaultUiState,
  action: VaultUiAction,
): VaultUiState {
  switch (action.type) {
    case 'OPEN_MODAL':
      if (state.isMutating) return state;
      return { ...state, activeModal: action.modal, bannerText: null };
    case 'SET_MUTATING':
      return { ...state, isMutating: action.mutating };
    case 'TOGGLE_SHOW_DELETED':
      if (state.isMutating) return state;
      return { ...state, showDeleted: !state.showDeleted };
    case 'SET_SEARCH':
      return { ...state, searchQuery: action.query };
    case 'SET_ENTITY_FILTER':
      return { ...state, entityFilter: action.entityType };
    case 'SET_DOC_TYPE_FILTER':
      return { ...state, docTypeFilter: action.docType };
    case 'SET_STATUS_FILTER':
      return { ...state, statusFilter: action.status };
    case 'SET_BANNER':
      return {
        ...state,
        bannerText: action.text ? sanitizeBidiText(action.text) : null,
        bannerTone: action.tone ?? 'info',
      };
    case 'DISMISS_MODAL':
      if (state.isMutating) return state;
      return { ...state, activeModal: null };
    case 'ESCAPE_PRESSED':
      if (state.isMutating) return state;
      if (state.activeModal !== null) {
        return { ...state, activeModal: null };
      }
      if (state.bannerText !== null) {
        return { ...state, bannerText: null };
      }
      return state;
    default:
      return state;
  }
}

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 1024) return `${Math.max(0, bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}
