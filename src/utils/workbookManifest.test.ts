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
  assert.ok(wbWsSrc.includes('handleMultiCellPaste'), 'WorkbookWorkspace must support Ctrl+V multi-cell paste');
  assert.ok(wbWsSrc.includes('handleFillDownSelected'), 'WorkbookWorkspace must support Fill Down');

  // Verify Universal Data Hub has ZERO legacy adapter pills or Template Profile clutter
  for (const legacyLabel of ['Generic WTS', 'Template Profile', 'Day Deliveries-365', 'Client v9_3', 'Vendor v1_2']) {
    assert.ok(!modalSrc.includes(legacyLabel), `ExcelRoundTripModal must not contain legacy label '${legacyLabel}'`);
  }
  assert.ok(modalSrc.includes('/api/workbook/universal-preview'));
  assert.ok(modalSrc.includes('/api/workbook/export-csv'));
  assert.ok(modalSrc.includes('/api/workbook/export-pdf'));

  // Verify ZERO hardcoded WHO / WAC UI labels ever regress across src/components/, translations.ts & index.html
  const transSrc = fs.readFileSync(path.join(srcRoot, 'i18n/translations.ts'), 'utf8');
  const indexHtmlSrc = fs.readFileSync(path.resolve(srcRoot, '../index.html'), 'utf8');
  const forbiddenUiPatterns: Array<{ label: string; regex: RegExp }> = [
    { label: '(WHO)', regex: /\(WHO\)/i },
    { label: '(WAC)', regex: /\(WAC\)/i },
    { label: '(WAC Locked)', regex: /\(WAC Locked\)/i },
    { label: 'WHO Input', regex: /\bWHO Input\b/i },
    { label: 'WAC Input', regex: /\bWAC Input\b/i },
    { label: 'WHO v9', regex: /\bWHO v9\b/i },
    { label: 'WAC v1', regex: /\bWAC v1\b/i },
    { label: 'FRC out of WHO', regex: /FRC out of WHO/i },
  ];

  const componentFiles: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.tsx') || entry.name.endsWith('.ts')) componentFiles.push(full);
    }
  };
  walk(path.join(srcRoot, 'components'));

  for (const filePath of [...componentFiles, path.join(srcRoot, 'i18n/translations.ts'), path.resolve(srcRoot, '../index.html')]) {
    const content = filePath.endsWith('index.html')
      ? indexHtmlSrc
      : filePath.endsWith('translations.ts')
        ? transSrc
        : fs.readFileSync(filePath, 'utf8');
    const relPath = path.relative(path.resolve(srcRoot, '..'), filePath);
    for (const { label, regex } of forbiddenUiPatterns) {
      assert.ok(
        !regex.test(content),
        `White-label guard failed: found hardcoded '${label}' in ${relPath}`,
      );
    }
  }

  // Verify PortalGuidanceBar is mounted in App.tsx and localized in EN/AR
  const appSrc = fs.readFileSync(path.join(srcRoot, 'App.tsx'), 'utf8');
  assert.ok(appSrc.includes('PortalGuidanceBar'), 'App.tsx must mount PortalGuidanceBar');
  assert.ok(appSrc.includes('subscribeWorkspaceSync'), 'App.tsx must subscribe to workspaceSync');
  assert.ok(appSrc.includes('notifyWorkspaceMutated'), 'App.tsx must notify workspaceSync on mutations');
  for (const key of [
    'hub.title',
    'hub.tabImport',
    'hub.tabExport',
    'guide.title',
    'wb.tool.addRow',
    'wb.tool.customColumns',
    'matrix.logDeliveryBtn',
    'wb.ribbon.savedSynced',
    'wb.ribbon.saving',
    'wb.ribbon.autoSave',
    'wb.ribbon.undo',
    'wb.ribbon.redo',
    'wb.ribbon.findReplace',
    'wb.ribbon.showDeleted',
    'wb.ribbon.restoreRow',
    'wb.status.sum',
    'wb.status.avg',
    'wb.status.rows',
    'wb.unsavedChanges',
    'wb.ribbon.readOnlySheet',
    'wb.ribbon.findNext',
    'wb.ribbon.replaceOne',
    'wb.ribbon.matchCount',
    'wb.ribbon.renameCol',
    'wb.col.earnedUsd',
    'wb.cleanSheet.btn',
    'wb.cleanSheet.modalTitle',
    'wb.snapshot.restoreNow',
    'wb.snapshot.historyTitle',
    'hub.modeTitle',
    'hub.modeMerge',
    'hub.modeAppend',
    'hub.modeCleanReplace',
    'errorBoundary.title',
    'errorBoundary.recover',
  ] as const) {
    assert.ok(TRANSLATIONS.en[key]?.trim().length > 0, `Missing EN ${key}`);
    assert.ok(TRANSLATIONS.ar[key]?.trim().length > 0, `Missing AR ${key}`);
  }

  // Verify WorkspaceErrorBoundary, 3-mode import, Clean Sheet, AbortController timeout, and RTL-safe sticky Daily Log
  assert.ok(appSrc.includes('WorkspaceErrorBoundary'), 'App.tsx must wrap workspace views in WorkspaceErrorBoundary');
  assert.ok(modalSrc.includes('merge_update') && modalSrc.includes('append_only') && modalSrc.includes('clean_replace'), 'ExcelRoundTripModal must expose all 3 import modes');
  assert.ok(modalSrc.includes('/api/workbook/snapshots'), 'ExcelRoundTripModal must support 1-click snapshot restore');
  assert.ok(wbWsSrc.includes('executeWithAbortTimeout'), 'WorkbookWorkspace must guard saves with AbortController timeout');
  assert.ok(wbWsSrc.includes('resolveLiveCellNumericOrString'), 'WorkbookWorkspace must compute live non-stale bottom status bar stats');
  assert.ok(wbWsSrc.includes("insetInlineStart: '230px'") && wbWsSrc.includes('table-fixed border-separate border-spacing-0'), 'Daily Delivery Log 365 must use table-fixed RTL-safe opaque sticky column offsets');
  assert.ok(wbWsSrc.includes('/api/workbook/health-audit'), 'WorkbookWorkspace must wire 1-click Cell Health Audit drawer');
  assert.ok(wbWsSrc.includes('/api/workbook/clean-sheet'), 'WorkbookWorkspace must wire Safe Clean Sheet modal');

  // Verify WorkbookWorkspace renders always-visible Save, editable fx bar, Show Deleted, right-click menu, status bar, sticky Daily Log totals, and full 6-sheet batch-save
  assert.ok(wbWsSrc.includes('/api/workbook/batch-save'), 'WorkbookWorkspace must persist via /api/workbook/batch-save');
  assert.ok(wbWsSrc.includes('waybill_updates'), 'WorkbookWorkspace batch-save must include waybill_updates');
  assert.ok(wbWsSrc.includes('beneficiary_updates'), 'WorkbookWorkspace batch-save must include beneficiary_updates');
  assert.ok(wbWsSrc.includes('water_source_updates'), 'WorkbookWorkspace batch-save must include water_source_updates');
  assert.ok(wbWsSrc.includes('custom_field_updates'), 'WorkbookWorkspace batch-save must include custom_field_updates');
  assert.ok(wbWsSrc.includes('aria-label="Formula bar input"'), 'WorkbookWorkspace must render editable fx formula bar');
  assert.ok(wbWsSrc.includes("t('wb.col.earnedUsd')"), 'Daily Delivery Log 365 must include Earned USD sticky summary column');
  assert.ok(wbWsSrc.includes('wb.ribbon.savedSynced'), 'WorkbookWorkspace must render live save state badge');
  assert.ok(wbWsSrc.includes('wb.ribbon.showDeleted'), 'WorkbookWorkspace must include Show Deleted toggle');
  assert.ok(wbWsSrc.includes('onContextMenu'), 'WorkbookWorkspace must support right-click context menu');
  assert.ok(wbWsSrc.includes('computeSelectionStats'), 'WorkbookWorkspace must render bottom status bar stats');
  assert.ok(wbWsSrc.includes('notifyWorkspaceMutated'), 'WorkbookWorkspace must emit workspaceSync events');

  // Verify Universal Dual-Action Bar (EntityActionBar), Global Quick-Add (+), Chart PNG/CSV/Drill-Down, and Official Branded F-01–F-09 Forms
  const actionBarPath = path.join(srcRoot, 'components/ui/EntityActionBar.tsx');
  assert.ok(fs.existsSync(actionBarPath), 'EntityActionBar.tsx must exist');
  const formsHubSrc = fs.readFileSync(path.join(srcRoot, 'components/OperationalFormsHub.tsx'), 'utf8');
  const chartShellSrc = fs.readFileSync(path.join(srcRoot, 'components/ui/ChartActionShell.tsx'), 'utf8');
  const waybillSrc = fs.readFileSync(path.join(srcRoot, 'components/WaybillTripLog.tsx'), 'utf8');
  const vcpSrc = fs.readFileSync(path.join(srcRoot, 'components/VendorControlPlane.tsx'), 'utf8');
  const matrixSrc = fs.readFileSync(path.join(srcRoot, 'components/DeliveryMatrix365.tsx'), 'utf8');

  for (const [name, src] of [
    ['OperationalFormsHub.tsx', formsHubSrc],
    ['FacilitiesAndRates.tsx', facSrc],
    ['WaybillTripLog.tsx', waybillSrc],
    ['VendorControlPlane.tsx', vcpSrc],
    ['WorkbookWorkspace.tsx', wbWsSrc],
    ['ChartActionShell.tsx', chartShellSrc],
  ] as const) {
    assert.ok(src.includes('EntityActionBar'), `${name} must mount EntityActionBar`);
  }

  assert.ok(appSrc.includes("t('quickAdd.title')"), 'App.tsx must render Global Quick-Add (+) menu');
  assert.ok(modalSrc.includes('entityHint'), 'ExcelRoundTripModal must support entityHint');
  assert.ok(chartShellSrc.includes('handleDownloadPng'), 'ChartActionShell must support PNG chart download');
  assert.ok(chartShellSrc.includes('onExportCsv') && chartShellSrc.includes('onOpenWorkbook'), 'ChartActionShell must support CSV export and Workbook drill-down');

  // Verify Official Operational Forms Hub uses backend PDF/CSV + live data and has zero hardcoded English leaks
  assert.ok(formsHubSrc.includes('/api/forms/'), 'OperationalFormsHub must integrate /api/forms/{code} endpoints');
  assert.ok(formsHubSrc.includes('VerificationMatrixSvg'), 'OperationalFormsHub must render verification QR/matrix on letterhead');
  for (const forbidden of ['No monthly plans scoped to this role', 'Prepared By:', 'Verified By:', 'Print / Save PDF']) {
    assert.ok(!formsHubSrc.includes(forbidden), `OperationalFormsHub must not contain hardcoded English '${forbidden}'`);
  }
  assert.ok(!facSrc.includes('>Add Subcontractor Rate Line<') && !facSrc.includes('Add Subcontractor Rate Line\n'), 'FacilitiesAndRates must localize Add Subcontractor Rate Line');
  assert.ok(!matrixSrc.includes('\n                          Reset Filters\n'), 'DeliveryMatrix365 must localize Reset Filters');
  assert.ok(!appSrc.includes('\n                      Reset Filters\n'), 'App.tsx must localize Reset Filters');

  // Verify all forms.* Arabic keys exist, are non-empty, and contain no untranslated English phrases
  const formKeys = Object.keys(TRANSLATIONS.en).filter((k) => k.startsWith('forms.')) as Array<keyof typeof TRANSLATIONS.en>;
  assert.ok(formKeys.length >= 90, `Expected comprehensive forms.* i18n coverage, got ${formKeys.length}`);
  for (const k of formKeys) {
    const arVal = TRANSLATIONS.ar[k];
    assert.ok(arVal && arVal.trim().length > 0, `Missing AR translation for ${k}`);
    assert.ok(!arVal.startsWith('.') && !arVal.startsWith(':'), `RTL bidi artifact on AR ${k}: ${arVal}`);
  }

  // Verify Granular Locks, Custom Add Row, Paste-as-New-Rows, and Smart HF Rename/Reassign wiring & EN/AR parity
  assert.ok(wbWsSrc.includes('/api/workbook/locks'), 'WorkbookWorkspace must integrate /api/workbook/locks');
  assert.ok(wbWsSrc.includes('openCustomAddModal'), 'WorkbookWorkspace must open Custom Add Row modal (never blindly cloning first HF)');
  assert.ok(wbWsSrc.includes('parseTsvToNewRows'), 'WorkbookWorkspace must support Paste Multiple Rows as New Entries');
  assert.ok(wbWsSrc.includes('setRowFacilityEditMode'), 'WorkbookWorkspace must support Rename Everywhere vs This Row Only');
  for (const key of [
    'wb.lock.btn',
    'wb.lock.toggleCell',
    'wb.lock.toggleRow',
    'wb.lock.toggleColumn',
    'wb.lock.protectSheet',
    'wb.lock.unprotectSheet',
    'wb.lock.blockedToast',
    'wb.addModal.title',
    'wb.addModal.customRowBtn',
    'wb.addModal.pasteNewRowsBtn',
    'wb.addModal.dupBudgetWarn',
    'wb.addModal.dupRateWarn',
    'wb.hfEdit.renameEverywhere',
    'wb.hfEdit.thisRowOnly',
    'hub.allSheetsHeading',
    'hub.assignTargetSheet',
    'hub.sheetStatus.willImport',
    'hub.sheetStatus.derivedAuto',
    'hub.sheetStatus.lockedRef',
    'hub.sheetStatus.empty',
    'hub.sheetStatus.unmatched',
    'hub.lockedBlockTitle',
    'hub.lockedBlockDetail',
    'hub.warn.summaryBanner',
    'hub.warn.showDetails',
    'hub.warn.hideDetails',
    'hub.warn.closedPeriod',
    'hub.warn.signedOrVerified',
    'hub.warn.signedPod',
    'hub.warn.protectedHistory',
    'hub.warn.activeTrips',
    'hub.warn.sourcePendingLab',
    'hub.warn.ltaLockedDiff',
  ] as const) {
    assert.ok(TRANSLATIONS.en[key]?.trim().length > 0, `Missing EN ${key}`);
    assert.ok(TRANSLATIONS.ar[key]?.trim().length > 0, `Missing AR ${key}`);
  }

  // Verify ExcelRoundTripModal surfaces 423 locked_target, sheet_overrides, structured warning_summary accordion, and expandable sample_rows preview
  assert.ok(modalSrc.includes('sheet_overrides'), 'ExcelRoundTripModal must support sheet_overrides');
  assert.ok(modalSrc.includes('locked_target') && modalSrc.includes('res.status === 423'), 'ExcelRoundTripModal must surface HTTP 423 locked_target blocks cleanly');
  assert.ok(modalSrc.includes('warning_summary') && modalSrc.includes('warningsExpanded'), 'ExcelRoundTripModal must render collapsible localized warning_summary');
  assert.ok(modalSrc.includes('expandedSampleSheets') && modalSrc.includes('hub.previewSampleRows'), 'ExcelRoundTripModal must render expandable Preview Mapped Rows (First 3 Rows) table');
  assert.ok(modalSrc.includes('unlockReferenceRates') && modalSrc.includes('unlock_reference_rates'), 'ExcelRoundTripModal must provide Vendor Admin unlock_reference_rates toggle');
  assert.ok(modalSrc.includes('sheet_accounting') && modalSrc.includes('hub.sheetAccountingPill'), 'ExcelRoundTripModal must display clear N/N sheets accounted pill');
  assert.ok(modalSrc.includes('default_subcontractor_name') && modalSrc.includes('detected_subcontractor_name'), 'ExcelRoundTripModal must support C3 subcontractor detection and override');
  assert.ok(wbWsSrc.includes('ltaUnlocked') && wbWsSrc.includes('lta_rate_updates') && wbWsSrc.includes('unlock_reference_rates'), 'WorkbookWorkspace must support Vendor Admin Unlock/Lock and inline editing of UNICEF LTA Rates (Ref)');
  for (const key of [
    'hub.previewSampleRows',
    'hub.hideSampleRows',
    'hub.noSampleRows',
    'hub.sampleRowIndex',
    'hub.unlockLtaToggle',
    'hub.unlockLtaDesc',
    'hub.unlockToImportBtn',
    'hub.sheetAccountingPill',
    'hub.subOverrideLabel',
    'wb.lta.unlockBtn',
    'wb.lta.lockBtn',
    'wb.lta.unlockedBanner',
    'wb.lta.lockedBanner',
    'wb.lta.addDestination',
    'wb.cleanSheet.noActiveRows',
    'wb.cleanSheet.allProtected',
    'wb.cleanSheet.previewFailed',
    'wb.delete.zeroAffected',
  ] as const) {
    assert.ok(TRANSLATIONS.en[key]?.trim().length > 0, `Missing EN ${key}`);
    assert.ok(TRANSLATIONS.ar[key]?.trim().length > 0, `Missing AR ${key}`);
  }

  // Clean Sheet / Delete persistence wiring: canonical sheet keys, backend entity mapping, and no fabricated counts
  assert.ok(wbWsSrc.includes("if (sheet === 'daily_log') return 'daily_delivery_log';"), 'sheetToBackendKey must map daily_log');
  assert.ok(wbWsSrc.includes("if (sheet === 'lta') return 'unicef_lta_rates';"), 'sheetToBackendKey must map lta');
  assert.ok(wbWsSrc.includes('toBackendEntityType'), 'Delete/restore must map grid row kinds to owning backend entity');
  assert.ok(!wbWsSrc.includes('archivable_count: activeSheetRowCount'), 'Clean Sheet preview must never fabricate counts on failure');
  assert.ok(!wbWsSrc.includes('res.status !== 401 && res.status !== 404'), 'batch-save 404 must not be silently swallowed');
  assert.ok(matrixSrc.includes('f.isActive !== false && !f.deletedAt'), 'DeliveryMatrix365 must exclude soft-deleted/inactive facilities by default');

  // Verify 6-Step Interactive Onboarding Guide, GuidedEmptyState across core modules, and full DeliveryMatrix365 EN/AR localization
  const onboardingSrc = fs.readFileSync(path.join(srcRoot, 'components/OnboardingGuide.tsx'), 'utf8');
  const guidedEmptyPath = path.join(srcRoot, 'components/ui/GuidedEmptyState.tsx');
  assert.ok(fs.existsSync(guidedEmptyPath), 'GuidedEmptyState.tsx must exist');
  assert.ok(onboardingSrc.includes("t('guide.continueNext')"), 'OnboardingGuide must render Continue Next Step CTA');
  assert.ok(onboardingSrc.includes("t('guide.completePill'"), 'OnboardingGuide must auto-collapse into compact progress pill when complete');
  assert.ok(onboardingSrc.includes("guide.action.importClientExcel") && onboardingSrc.includes("guide.action.addFacility") && onboardingSrc.includes("guide.action.importSubExcel"), 'OnboardingGuide must include direct quick action buttons');
  assert.ok(onboardingSrc.includes("activeRole === 'client_portal'") && onboardingSrc.includes("activeRole === 'subcontractor_portal'") && onboardingSrc.includes("activeRole === 'water_source_portal'"), 'OnboardingGuide must provide role-aware quick-start banners for all 5 portals');

  const dashSrc = fs.readFileSync(path.join(srcRoot, 'components/ExecutiveDashboard.tsx'), 'utf8');
  const invSrc = fs.readFileSync(path.join(srcRoot, 'components/InvoicingModule.tsx'), 'utf8');
  for (const [name, src] of [
    ['DeliveryMatrix365.tsx', matrixSrc],
    ['FacilitiesAndRates.tsx', facSrc],
    ['ExecutiveDashboard.tsx', dashSrc],
    ['WorkbookWorkspace.tsx', wbWsSrc],
    ['InvoicingModule.tsx', invSrc],
  ] as const) {
    assert.ok(src.includes('GuidedEmptyState'), `${name} must wire GuidedEmptyState for zero-row states`);
  }

  // Verify DeliveryMatrix365 has zero remaining hardcoded English UI headers/labels
  for (const hardcoded of [
    "'Full 365 Days'",
    'Fri–Sat · Yemen Weekend',
    '· Daily Qty (Liters)',
    'Waybill / DN, FRC Chlorine &amp; PoD Compliance Log',
    'Client-specific FRC thresholds applied',
    '<th className="py-2.5 px-3">Date</th>',
    '<th className="py-2.5 px-3">Waybill / DN</th>',
    '<th className="py-2.5 px-3">PoD Signed</th>',
    '<th className="py-2.5 px-3">Hygiene</th>',
  ]) {
    assert.ok(!matrixSrc.includes(hardcoded), `DeliveryMatrix365.tsx must localize '${hardcoded}'`);
  }

  // Verify all new onboarding, GuidedEmptyState, and DeliveryMatrix365 EN/AR keys exist in both locales
  for (const key of [
    'guide.continueNext',
    'guide.completePill',
    'guide.quickStartBadge',
    'guide.action.importClientExcel',
    'guide.action.addFacility',
    'guide.action.importSubExcel',
    'guide.admin.subRateAndLog',
    'guide.admin.subRateAndLogDesc',
    'guide.portal.clientSubtitle',
    'guide.portal.subSubtitle',
    'guide.portal.sourceSubtitle',
    'guide.portal.benSubtitle',
    'empty.prereqLabel',
    'empty.importClientExcel',
    'empty.importSubExcel',
    'empty.downloadTemplate',
    'empty.importExcel',
    'empty.addRow',
    'empty.openDailyLog',
    'empty.openWorkbook',
    'empty.dashboardTitle',
    'empty.dashboardDesc',
    'empty.dashboardSubDesc',
    'empty.matrixTitle',
    'empty.matrixDesc',
    'empty.matrixPrereq',
    'empty.subRatesTitle',
    'empty.subRatesDesc',
    'empty.subRatesPrereq',
    'empty.workbookTitle',
    'empty.workbookDesc',
    'empty.workbookDailyPrereq',
    'empty.clientInvoicesTitle',
    'empty.clientInvoicesDesc',
    'empty.clientInvoicesPrereq',
    'empty.paymentCertsTitle',
    'empty.paymentCertsDesc',
    'empty.paymentCertsPrereq',
    'empty.deliveriesLogTitle',
    'empty.deliveriesLogDesc',
    'matrix.full365Days',
    'matrix.month.0',
    'matrix.month.1',
    'matrix.month.2',
    'matrix.month.3',
    'matrix.month.4',
    'matrix.month.5',
    'matrix.month.6',
    'matrix.month.7',
    'matrix.month.8',
    'matrix.month.9',
    'matrix.month.10',
    'matrix.month.11',
    'matrix.dow.sun',
    'matrix.dow.mon',
    'matrix.dow.tue',
    'matrix.dow.wed',
    'matrix.dow.thu',
    'matrix.dow.fri',
    'matrix.dow.sat',
    'matrix.friSatYemenWeekend',
    'matrix.dailyQtyLiters',
    'matrix.totalsAndValue365',
    'matrix.waybillLogTitle',
    'matrix.recordedDeliveriesSummary',
    'matrix.clientSpecificFrc',
    'matrix.targetFrcRange',
    'matrix.col.date',
    'matrix.col.client',
    'matrix.col.vendor',
    'matrix.col.facility',
    'matrix.col.volL',
    'matrix.col.waybillDn',
    'matrix.col.tankerDriver',
    'matrix.col.frcPpm',
    'matrix.col.podSigned',
    'matrix.col.hygiene',
    'matrix.col.clientStatus',
    'matrix.col.namedClientStatus',
    'matrix.col.verification',
    'matrix.pod.signed',
    'matrix.pod.unsigned',
    'matrix.hygiene.clean',
    'matrix.hygiene.flagged',
    'matrix.action.verify',
    'matrix.action.reject',
    'matrix.daysActive',
    'matrix.noDeliveryOnDate',
    'matrix.filteredOutNotice',
    'matrix.specLabel',
    'matrix.modal.title',
    'matrix.modal.subcontractor',
    'matrix.modal.deliveryDate',
    'matrix.modal.qtyLiters',
    'matrix.modal.waybillNo',
    'matrix.modal.truckPlate',
    'matrix.modal.driverName',
    'matrix.modal.tankerClean',
    'matrix.modal.podSigned',
    'matrix.modal.saveDelivery',
    'matrix.modal.frcOutOfRange',
  ] as const) {
    assert.ok(TRANSLATIONS.en[key]?.trim().length > 0, `Missing EN ${key}`);
    assert.ok(TRANSLATIONS.ar[key]?.trim().length > 0, `Missing AR ${key}`);
  }

  // Verify Client Contract Rate Card is 100% user-driven (zero hardcoded LRPS-9176019, 2028-06-20, LTA_RATES_28, or Yemen hubs)
  for (const [name, src] of [
    ['LtaRateTable.tsx', ltaSrc],
    ['FacilitiesAndRates.tsx', facSrc],
    ['WorkbookWorkspace.tsx', wbWsSrc],
  ] as const) {
    assert.ok(!src.includes('LTA_RATES_28'), `${name} must not import or fall back to hardcoded LTA_RATES_28`);
    assert.ok(!src.includes('LRPS-9176019'), `${name} must not hardcode LRPS-9176019`);
    assert.ok(!src.includes('2028-06-20'), `${name} must not hardcode validity date 2028-06-20`);
  }
  for (const hub of ["'Aden FO'", "'Mukalla FO'", '"Sana\'a FO"', "'Ibb FO'", "'Hodeidah FO'", '"Sa\'ada FO"']) {
    assert.ok(!ltaSrc.includes(hub), `LtaRateTable.tsx must not hardcode hub pill ${hub}`);
  }
  assert.ok(ltaSrc.includes('GuidedEmptyState'), 'LtaRateTable.tsx must render GuidedEmptyState when 0 rate rows exist');
  assert.ok(ltaSrc.includes('/api/admin/lta-rates'), 'LtaRateTable.tsx must wire full CRUD against /api/admin/lta-rates');
  assert.ok(ltaSrc.includes("t('lta.addRateRow')") && ltaSrc.includes("t('lta.importExcelCsv')"), 'LtaRateTable.tsx must render Add Rate Row and Import Excel / CSV CTAs');

  for (const key of [
    'lta.titleAll',
    'lta.titleClient',
    'lta.subtitleAdmin',
    'lta.subtitleClient',
    'lta.destinationCount',
    'lta.validUntil',
    'lta.allHubs',
    'lta.searchPlaceholder',
    'lta.showingCount',
    'lta.currencyUsd',
    'lta.addRateRow',
    'lta.importExcelCsv',
    'lta.emptyTitle',
    'lta.emptyDesc',
    'lta.noFilterMatch',
    'lta.resetFilters',
    'lta.col.hub',
    'lta.col.destination',
    'lta.col.lookupKey',
    'lta.col.water',
    'lta.col.asphalt',
    'lta.col.nonAsphalt',
    'lta.col.pumpy',
    'lta.col.clientUnitRate',
    'lta.col.subCostRate',
    'lta.col.marginPct',
    'lta.col.contractRef',
    'lta.col.validUntil',
    'lta.action.edit',
    'lta.action.delete',
    'lta.action.lock',
    'lta.action.unlock',
    'lta.modal.addTitle',
    'lta.modal.editTitle',
    'lta.modal.save',
    'lta.deleteConfirm',
    'lta.errorRequired',
    'lta.savedMsg',
    'lta.deletedMsg',
    'lta.noRatesDropdown',
  ] as const) {
    assert.ok(TRANSLATIONS.en[key]?.trim().length > 0, `Missing EN ${key}`);
    assert.ok(TRANSLATIONS.ar[key]?.trim().length > 0, `Missing AR ${key}`);
  }
});
