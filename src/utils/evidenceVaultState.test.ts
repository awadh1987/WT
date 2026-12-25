import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  ROLE_UPLOADABLE_DOC_TYPES,
  VaultDocument,
  createInitialVaultUiState,
  evaluateEvidenceCompleteness,
  formatFileSize,
  reduceVaultUiState,
} from './evidenceVaultState';
import { TRANSLATIONS } from '../i18n/translations';

function makeDoc(overrides: Partial<VaultDocument>): VaultDocument {
  return {
    id: 'doc-1',
    entity_type: 'client_invoice',
    entity_id: 'inv-1',
    doc_type: 'pod',
    title: 'Signed POD',
    file_name: 'pod.pdf',
    mime_type: 'application/pdf',
    file_size_bytes: 2048,
    sha256_hash: 'a'.repeat(64),
    version: 1,
    supersedes_doc_id: null,
    verification_status: 'verified',
    verified_by: 'who@who.int',
    verified_at: '2026-02-14T10:00:00Z',
    rejection_reason: null,
    uploaded_by_role: 'vendor_admin',
    uploaded_by: 'admin@wac.ye',
    deleted_at: null,
    deleted_by: null,
    delete_reason: null,
    created_at: '2026-02-14T09:00:00Z',
    ...overrides,
  };
}

test('evaluateEvidenceCompleteness flags missing POD, pending POD, missing FRC, and out-of-spec FRC', () => {
  const empty = evaluateEvidenceCompleteness([], { requirePod: true, requireFrc: true });
  assert.equal(empty.isComplete, false);
  assert.deepEqual(empty.warningCodes, ['missing_pod', 'missing_frc']);

  const pendingPodOnly = evaluateEvidenceCompleteness(
    [makeDoc({ doc_type: 'pod', verification_status: 'pending' })],
    { requirePod: true, requireFrc: true, frcOutOfSpecCount: 1 },
  );
  assert.equal(pendingPodOnly.isComplete, false);
  assert.deepEqual(pendingPodOnly.warningCodes, ['pending_pod', 'missing_frc', 'frc_out_of_spec']);

  const complete = evaluateEvidenceCompleteness(
    [
      makeDoc({ id: 'd1', doc_type: 'pod', verification_status: 'verified' }),
      makeDoc({ id: 'd2', doc_type: 'frc_slip', verification_status: 'pending' }),
    ],
    { requirePod: true, requireFrc: true, frcOutOfSpecCount: 0, missingPodRecordCount: 0 },
  );
  assert.equal(complete.isComplete, true);
  assert.deepEqual(complete.warningCodes, []);
});

test('reduceVaultUiState handles modal transitions, Escape dismiss, and in-flight mutation lock', () => {
  let state = createInitialVaultUiState();
  state = reduceVaultUiState(state, { type: 'OPEN_MODAL', modal: { kind: 'upload' } });
  assert.deepEqual(state.activeModal, { kind: 'upload' });

  // Lock dismissal while upload/verify/delete mutation is actively in-flight
  state = reduceVaultUiState(state, { type: 'SET_MUTATING', mutating: true });
  const lockedEsc = reduceVaultUiState(state, { type: 'ESCAPE_PRESSED' });
  assert.deepEqual(lockedEsc.activeModal, { kind: 'upload' });
  const lockedDismiss = reduceVaultUiState(lockedEsc, { type: 'DISMISS_MODAL' });
  assert.deepEqual(lockedDismiss.activeModal, { kind: 'upload' });

  // Once settled, Escape dismisses modal first, then banner
  state = reduceVaultUiState(state, { type: 'SET_MUTATING', mutating: false });
  state = reduceVaultUiState(state, { type: 'SET_BANNER', text: '.Identical file already attached.' });
  assert.equal(state.bannerText, 'Identical file already attached');
  state = reduceVaultUiState(state, { type: 'ESCAPE_PRESSED' });
  assert.equal(state.activeModal, null);
  assert.equal(state.bannerText, 'Identical file already attached');
  state = reduceVaultUiState(state, { type: 'ESCAPE_PRESSED' });
  assert.equal(state.bannerText, null);

  assert.equal(formatFileSize(512), '512 B');
  assert.equal(formatFileSize(2048), '2.0 KB');
});

test('EvidenceVaultPanel and AttachmentChipBar enforce party doc-type firewalls and full portal wiring', () => {
  assert.ok(!ROLE_UPLOADABLE_DOC_TYPES.client_portal.includes('vendor_bill'));
  assert.ok(!ROLE_UPLOADABLE_DOC_TYPES.client_portal.includes('payment_certificate'));
  assert.ok(!ROLE_UPLOADABLE_DOC_TYPES.subcontractor_portal.includes('client_invoice'));
  assert.ok(!ROLE_UPLOADABLE_DOC_TYPES.beneficiary_portal.includes('client_invoice'));
  assert.ok(!ROLE_UPLOADABLE_DOC_TYPES.water_source_portal.includes('client_invoice'));

  const srcRoot = path.resolve(import.meta.dirname, '..');
  assert.match(fs.readFileSync(path.join(srcRoot, 'App.tsx'), 'utf8'), /EvidenceVaultPanel/);

  const chipTargets = [
    'components/WaybillTripLog.tsx',
    'components/DeliveryMatrix365.tsx',
    'components/FacilitiesAndRates.tsx',
    'components/InvoicingModule.tsx',
    'components/SubcontractorPortal.tsx',
    'components/BeneficiaryPortal.tsx',
    'components/WaterSourcePortal.tsx',
  ];
  for (const rel of chipTargets) {
    const src = fs.readFileSync(path.join(srcRoot, rel), 'utf8');
    assert.match(src, /AttachmentChipBar/, `${rel} must embed AttachmentChipBar`);
  }

  // Bilingual EN & AR vault keys exist with no trailing period bidi artifact
  for (const k of [
    'nav.evidence-vault',
    'vault.title',
    'vault.upload',
    'vault.bundleZip',
    'vault.verify',
    'vault.reject',
    'vault.replace',
    'vault.delete',
    'vault.restore',
    'vault.dismiss',
    'vault.missingPod',
    'vault.missingFrc',
  ] as const) {
    assert.ok(TRANSLATIONS.en[k], `Missing EN key ${k}`);
    assert.ok(TRANSLATIONS.ar[k], `Missing AR key ${k}`);
    assert.ok(!TRANSLATIONS.en[k].endsWith('.'), `EN key ${k} must not end with trailing period`);
    assert.ok(!TRANSLATIONS.ar[k].endsWith('.'), `AR key ${k} must not end with trailing period`);
  }
});
