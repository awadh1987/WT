import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { buildWorkbookSheetManifest } from './workbookManifest';
import { TRANSLATIONS } from '../i18n/translations';

test('buildWorkbookSheetManifest routes all WHO v9_3 sheets in exact dependency order', () => {
  const manifest = buildWorkbookSheetManifest({
    sheetNames: [
      'Executive Dashboard',
      'Periodic Reports',
      'Daily Delivery Log',
      'Budget Breakdown',
      'Year Calendar',
      'UNICEF LTA Rates (Ref)',
    ],
    sourceSheet: 'Daily Delivery Log',
    role: 'vendor_admin',
    acceptedDeliveriesCount: 5,
    quarantinedRows: [],
    budgetLines: [
      {
        row: 7,
        facilityName: 'Al-Sadaqa Hospital',
        hubDestination: 'Aden FO | Aden',
        monthlyLiters: 100000,
        durationMonths: 3,
        kmAsphalt: 12,
        kmNonAsphalt: 0,
        kmPumpy: 0,
      },
    ],
    subRateLines: [],
  });

  assert.equal(manifest.sheets.length, 6);
  // Dependency order: LTA verify first -> Budget Breakdown -> Daily Delivery Log -> Derived/Calendar snapshots
  assert.equal(manifest.sheets[0].sheetName, 'UNICEF LTA Rates (Ref)');
  assert.equal(manifest.sheets[0].writable, false);
  assert.equal(manifest.sheets[0].status, 'Read-Only Check');

  assert.equal(manifest.sheets[1].sheetName, 'Budget Breakdown');
  assert.equal(manifest.sheets[1].writable, true);
  assert.equal(manifest.sheets[1].status, 'Ready');

  assert.equal(manifest.sheets[2].sheetName, 'Daily Delivery Log');
  assert.equal(manifest.sheets[2].writable, true);
  assert.equal(manifest.sheets[2].detectedRows, 5);

  assert.deepEqual(manifest.defaultSelectedSheets, ['Budget Breakdown', 'Daily Delivery Log']);
});

test('buildWorkbookSheetManifest enforces RBAC on Subcontractor v1 sheets and quarantines unrecognized sheets', () => {
  const manifest = buildWorkbookSheetManifest({
    sheetNames: [
      'Subcontractor Rate Card',
      'Waybill & Trip Log',
      'Daily Delivery Log',
      'Unknown Extra Sheet',
    ],
    sourceSheet: 'Waybill & Trip Log',
    role: 'subcontractor_portal',
    acceptedDeliveriesCount: 2,
    quarantinedRows: [],
    budgetLines: [],
    subRateLines: [
      {
        row: 7,
        facilityName: 'Zinjibar Hospital',
        governorateArea: 'Abyan',
        assignedMonthlyLiters: 100000,
        durationMonths: 3,
        waterRateUsdM3: 0.75,
        asphaltRateUsdKm: 0.5,
        nonAsphaltRateUsdKm: 0.6,
        pumpyRateUsdKm: 0.75,
        kmAsphalt: 10,
        kmNonAsphalt: 0,
        kmPumpy: 0,
      },
    ],
  });

  const rateCard = manifest.sheets.find((s) => s.sheetName === 'Subcontractor Rate Card')!;
  assert.equal(rateCard.writable, false);
  assert.equal(rateCard.status, 'Read-Only Check');

  const wbSheet = manifest.sheets.find((s) => s.sheetName === 'Waybill & Trip Log')!;
  assert.equal(wbSheet.writable, true);
  assert.equal(wbSheet.status, 'Ready');

  const unknown = manifest.sheets.find((s) => s.sheetName === 'Unknown Extra Sheet')!;
  assert.equal(unknown.status, 'Quarantined');
  assert.equal(unknown.writable, false);
});

test('StickySaveBar, Row Audit Controls, and Escape/Dismiss parity are wired across all key views in EN and AR', () => {
  const srcRoot = path.resolve(process.cwd(), 'src');

  // Verify StickySaveBar wired on all 4 editable views
  for (const rel of [
    'components/FacilitiesAndRates.tsx',
    'components/DeliveryMatrix365.tsx',
    'components/SettingsControlPanel.tsx',
    'components/AdminBrandingAndBilling.tsx',
  ]) {
    const content = fs.readFileSync(path.join(srcRoot, rel), 'utf8');
    assert.ok(content.includes('StickySaveBar'), `${rel} must mount StickySaveBar`);
  }

  // Verify Row Amend / Soft-Delete / Restore / History wired in FacilitiesAndRates, LtaRateTable, WaybillTripLog
  const facSrc = fs.readFileSync(path.join(srcRoot, 'components/FacilitiesAndRates.tsx'), 'utf8');
  assert.ok(facSrc.includes('RowAmendModal'));
  assert.ok(facSrc.includes('RowSoftDeleteModal'));
  assert.ok(facSrc.includes('RowHistoryModal'));
  assert.ok(facSrc.includes('rowActions.showDeleted'));

  const ltaSrc = fs.readFileSync(path.join(srcRoot, 'components/LtaRateTable.tsx'), 'utf8');
  assert.ok(ltaSrc.includes('RowHistoryModal'));
  assert.ok(ltaSrc.includes('rowActions.actions'));

  const wbSrc = fs.readFileSync(path.join(srcRoot, 'components/WaybillTripLog.tsx'), 'utf8');
  assert.ok(wbSrc.includes('RowAmendModal'));
  assert.ok(wbSrc.includes('RowSoftDeleteModal'));
  assert.ok(wbSrc.includes('RowHistoryModal'));

  const modalSrc = fs.readFileSync(path.join(srcRoot, 'components/ExcelRoundTripModal.tsx'), 'utf8');
  assert.ok(modalSrc.includes("e.key === 'Escape'"));
  assert.ok(modalSrc.includes('Multi-Sheet Routing Manifest'));
  assert.ok(modalSrc.includes('variance_flags'));

  const dcSrc = fs.readFileSync(path.join(srcRoot, 'components/DataControlPanel.tsx'), 'utf8');
  assert.ok(dcSrc.includes("e.key !== 'Escape'"), 'DataControlPanel must wire Escape-to-dismiss on modals/drawers');

  // Verify bilingual rowActions.* keys exist in both EN and AR
  for (const key of [
    'rowActions.actions',
    'rowActions.amend',
    'rowActions.softDelete',
    'rowActions.restore',
    'rowActions.history',
    'rowActions.showDeleted',
    'nav.workbook',
    'wb.title',
    'excel.exportFullCanonical',
  ] as const) {
    assert.ok(TRANSLATIONS.en[key]?.trim().length > 0, `Missing EN ${key}`);
    assert.ok(TRANSLATIONS.ar[key]?.trim().length > 0, `Missing AR ${key}`);
  }

  // Verify zero duplicate screen-level Excel adapter/import buttons across portal subviews
  for (const rel of [
    'components/VendorControlPlane.tsx',
    'components/SubcontractorPortal.tsx',
    'components/ClientPortal.tsx',
    'components/BeneficiaryPortal.tsx',
    'components/FacilitiesAndRates.tsx',
    'components/DeliveryMatrix365.tsx',
  ]) {
    const content = fs.readFileSync(path.join(srcRoot, rel), 'utf8');
    assert.ok(!content.includes('onOpenExcelAdapter('), `${rel} must not render duplicate Excel adapter buttons`);
    assert.ok(!content.includes('Import v9_2 / v1 Excel'), `${rel} must not render duplicate Excel import buttons`);
    assert.ok(!content.includes("t('empty.importV9Workbook')"), `${rel} must not render duplicate v9 import buttons`);
  }

  // Verify WorkbookWorkspace enforces strict per-portal sheet visibility
  const wbWsSrc = fs.readFileSync(path.join(srcRoot, 'components/WorkbookWorkspace.tsx'), 'utf8');
  assert.ok(wbWsSrc.includes("id: 'budget', labelKey: 'wb.sheet.budget', roles: ['vendor_admin', 'client_portal']"));
  assert.ok(wbWsSrc.includes("id: 'rate_card', labelKey: 'wb.sheet.rateCard', roles: ['vendor_admin', 'subcontractor_portal']"));
  assert.ok(wbWsSrc.includes("id: 'lta', labelKey: 'wb.sheet.lta', roles: ['vendor_admin', 'client_portal'], locked: true"));
});
