import assert from 'node:assert/strict';
import test from 'node:test';
import { createInitialTenantDatasets } from '../data/seedTenants';
import {
  buildBeneficiaryReceiptWorkbookXlsx,
  buildClientBudgetV92WorkbookXlsx,
  buildSubcontractorV12WorkbookXlsx,
  getAllowedAdapterProfilesForRole,
  parseAdapterDeliveriesXlsx,
  parseBeneficiaryReceiptWorkbookXlsx,
} from './excelAdapters';
import {
  UNSUPPORTED_WORKBOOK_SHEETS_CODE,
  parseDeliveriesFromXlsxBytes,
  parseWorksheetXmlRows,
  readZipEntries,
  serializeWorkbookToXlsxBytes,
} from './excelWorkbook';
import { TRANSLATIONS } from '../i18n/translations';

function getWorkspace() {
  return createInitialTenantDatasets()['wac'];
}

async function readAllSheetHeaders(bytes: Uint8Array): Promise<string[][]> {
  const entries = await readZipEntries(bytes);
  const results: string[][] = [];
  for (const [name, data] of entries.entries()) {
    if (/^xl\/worksheets\/sheet\d+\.xml$/.test(name)) {
      const xml = new TextDecoder().decode(data);
      const rows = parseWorksheetXmlRows(xml, []);
      if (rows.length > 0) results.push(rows[0]);
    }
  }
  return results;
}

test('Phase 5 adapter RBAC matrix exposes v9_2, v1_2, and beneficiary_portal strictly to allowed roles', () => {
  const adminIds = getAllowedAdapterProfilesForRole('vendor_admin').map((p) => p.id);
  assert.deepEqual(adminIds, [
    'generic_wts',
    'client_budget_v9_2',
    'subcontractor_template_v1_2',
    'beneficiary_portal',
  ]);
  assert.deepEqual(
    getAllowedAdapterProfilesForRole('client_portal').map((p) => p.id),
    ['generic_wts', 'client_budget_v9_2'],
  );
  assert.deepEqual(
    getAllowedAdapterProfilesForRole('subcontractor_portal').map((p) => p.id),
    ['generic_wts', 'subcontractor_template_v1_2'],
  );
  assert.deepEqual(
    getAllowedAdapterProfilesForRole('beneficiary_portal').map((p) => p.id),
    ['generic_wts', 'beneficiary_portal'],
  );
});

test('client_budget_v9_2 exports all 6 sheets and strictly redacts subcontractor/cost/margin data for client_portal', async () => {
  const ws = getWorkspace();
  const clientId = ws.clients[0].clientId;

  const clientExport = buildClientBudgetV92WorkbookXlsx(ws, {
    role: 'client_portal',
    clientId,
    year: 2026,
  });
  assert.deepEqual(clientExport.sheetNames, [
    'Executive Dashboard',
    'Budget Breakdown',
    'Daily Delivery Log',
    'Year Calendar',
    'Periodic Reports',
    'Reference LTA Rates',
  ]);
  const allHeaders = (await readAllSheetHeaders(clientExport.bytes)).flat().map((h) => h.toLowerCase());
  for (const forbidden of [
    'subcontractor_id',
    'vendor_code',
    'plate_no',
    'driver_name',
    'driver_phone',
    'subcontractor_cost_rate_usd',
    'subcontractor_amount_usd',
    'unit_margin_usd',
    'gross_margin_usd',
  ]) {
    assert.ok(!allHeaders.includes(forbidden), `client_budget_v9_2 leaked forbidden column '${forbidden}'`);
  }

  // Vendor admin retains full visibility including margins
  const adminExport = buildClientBudgetV92WorkbookXlsx(ws, {
    role: 'vendor_admin',
    year: 2026,
  });
  const adminHeaders = (await readAllSheetHeaders(adminExport.bytes)).flat().map((h) => h.toLowerCase());
  assert.ok(adminHeaders.includes('subcontractor_cost_rate_usd'));
  assert.ok(adminHeaders.includes('gross_margin_usd'));

  // Subcontractor denied client_budget_v9_2 export
  assert.throws(
    () =>
      buildClientBudgetV92WorkbookXlsx(ws, {
        role: 'subcontractor_portal',
        subcontractorId: ws.subcontractors[0].subcontractorId,
      }),
    /403/,
  );

  // Client portal is export-only on client_budget_v9_2 deliveries
  await assert.rejects(
    () =>
      parseAdapterDeliveriesXlsx({
        profile: 'client_budget_v9_2',
        bytes: clientExport.bytes,
        filename: 'client.xlsx',
        workspace: ws,
        scope: { role: 'client_portal', clientId },
      }),
    /403/,
  );
});

test('subcontractor_template_v1_2 exports all 6 sheets and strictly redacts client/LTA/AR data for subcontractor_portal', async () => {
  const ws = getWorkspace();
  const subId = ws.subcontractors[1]?.subcontractorId ?? ws.subcontractors[0].subcontractorId;

  const subExport = buildSubcontractorV12WorkbookXlsx(ws, {
    role: 'subcontractor_portal',
    subcontractorId: subId,
    year: 2026,
  });
  assert.deepEqual(subExport.sheetNames, [
    'Executive Dashboard',
    'Subcontractor Rate Card',
    'Daily Delivery Log',
    'Periodic Reports',
    'Waybill & Trip Log',
    'Year Calendar',
  ]);
  const allHeaders = (await readAllSheetHeaders(subExport.bytes)).flat().map((h) => h.toLowerCase());
  for (const forbidden of [
    'client_id',
    'client_code',
    'client_name',
    'contract_id',
    'client_waybill_ref',
    'client_unit_rate_usd',
    'client_amount_usd',
    'client_invoice_green_light',
    'gross_margin_usd',
  ]) {
    assert.ok(!allHeaders.includes(forbidden), `subcontractor_template_v1_2 leaked forbidden column '${forbidden}'`);
  }
});

test('beneficiary_portal receipt adapter round-trips safely, strips restricted fields, and quarantines invalid/cross-site rows', async () => {
  const ws = getWorkspace();
  const targetFac = ws.facilities[0];
  const ownTrip = ws.dispatchTrips!.find((t) => t.beneficiaryId === targetFac.id)!;
  const otherTrip = ws.dispatchTrips!.find((t) => t.beneficiaryId !== targetFac.id);

  // Export
  const exported = buildBeneficiaryReceiptWorkbookXlsx(ws, {
    role: 'beneficiary_portal',
    beneficiaryId: targetFac.id,
  });
  assert.deepEqual(exported.sheetNames, ['Beneficiary Receipt Log']);
  const headers = (await readAllSheetHeaders(exported.bytes))[0].map((h) => h.toLowerCase());
  for (const forbidden of [
    'subcontractor_id',
    'plate_no',
    'truck_plate',
    'driver_phone',
    'source_id',
    'owner_name',
    'unit_rate_usd',
    'cost_rate_usd',
    'client_amount_usd',
    'gross_margin_usd',
  ]) {
    assert.ok(!headers.includes(forbidden), `beneficiary_portal export leaked forbidden column '${forbidden}'`);
  }

  // Import with 1 valid + 1 invalid status + 1 unknown waybill + 1 cross-facility waybill
  const uploadBytes = serializeWorkbookToXlsxBytes([
    {
      title: 'Beneficiary Receipt Log',
      rows: [
        [
          'Client Waybill Ref',
          'Delivery Date',
          'Scheduled Liters',
          'Received Liters',
          'Hatch/Valve Seal Match',
          'FRC (mg/L)',
          'Turbidity (NTU)',
          'Taste OK',
          'Visual OK',
          'Smell OK',
          'Beneficiary Status',
          'Notes',
        ],
        [
          ownTrip.clientWaybillRef ?? ownTrip.waybillNo,
          '2026-03-02',
          20000,
          19800,
          'YES',
          0.35,
          1.4,
          'YES',
          'YES',
          'YES',
          'confirmed',
          'All seals intact',
        ],
        [
          ownTrip.clientWaybillRef ?? ownTrip.waybillNo,
          '2026-03-02',
          20000,
          20000,
          'YES',
          0.35,
          1.4,
          'YES',
          'YES',
          'YES',
          'maybe',
          'Bad status',
        ],
        [
          'CWB-UNKNOWN-999',
          '2026-03-02',
          10000,
          10000,
          'YES',
          0.3,
          1.0,
          'YES',
          'YES',
          'YES',
          'confirmed',
          'Unknown waybill',
        ],
        ...(otherTrip
          ? [
              [
                otherTrip.clientWaybillRef ?? otherTrip.waybillNo,
                '2026-03-02',
                10000,
                10000,
                'YES',
                0.3,
                1.0,
                'YES',
                'YES',
                'YES',
                'confirmed',
                'Cross-site IDOR',
              ],
            ]
          : []),
      ],
    },
  ]);

  const res = await parseBeneficiaryReceiptWorkbookXlsx({
    bytes: uploadBytes,
    workspace: ws,
    scope: { role: 'beneficiary_portal', beneficiaryId: targetFac.id },
  });
  assert.equal(res.accepted.length, 1);
  assert.equal(res.accepted[0].beneficiaryStatus, 'confirmed');
  assert.equal(res.accepted[0].sealsIntact, true);
  assert.equal(res.accepted[0].receivedLiters, 19800);
  const qCodes = res.quarantined.map((q) => q.errorCode);
  assert.ok(qCodes.includes('INVALID_STATUS'));
  assert.ok(qCodes.includes('UNKNOWN_WAYBILL'));
  if (otherTrip) {
    assert.ok(qCodes.includes('UNAUTHORIZED_SCOPE'));
  }
});

test('imports native WHO v9_2 workbook sheets (Budget Breakdown, Daily Delivery Log, UNICEF LTA Rates (Ref)) without false rejection', async () => {
  const ws = getWorkspace();
  const fac = ws.facilities[0];

  // 1) Round-trip exported client_budget_v9_2 workbook (contains Daily Delivery Log)
  const exportedV9 = buildClientBudgetV92WorkbookXlsx(ws, {
    role: 'vendor_admin',
    year: 2026,
  });
  const parsedRoundTrip = await parseAdapterDeliveriesXlsx({
    profile: 'client_budget_v9_2',
    bytes: exportedV9.bytes,
    filename: 'WHO_Yemen_Water_Trucking_Budget_Breakdown-v9_2.xlsx',
    workspace: ws,
    scope: { role: 'vendor_admin' },
  });
  assert.equal(parsedRoundTrip.sourceSheet, 'Daily Delivery Log');
  assert.ok(parsedRoundTrip.accepted.length > 0, 'Expected Daily Delivery Log deliveries to parse cleanly');

  // 2) Native WHO v9_2 template containing Budget Breakdown + Daily Delivery Log (year header) + UNICEF LTA Rates (Ref)
  const v9TemplateBytes = serializeWorkbookToXlsxBytes([
    { title: 'Executive Dashboard', rows: [['Metric', 'Value'], ['Budget', 2820]] },
    {
      title: 'Budget Breakdown',
      rows: [['#', 'Health Facility', 'Hub / Destination', 'Monthly Liters', 'Duration'], [1, fac.name, 'Aden FO | Aden', 100000, 3]],
    },
    {
      title: 'Daily Delivery Log',
      rows: [
        ['facility_id', 'facility_name', '2026-03-01', '2026-03-02'],
        [fac.id, fac.name, 20000, 15000],
      ],
    },
    { title: 'Year Calendar', rows: [['date', 'is_weekend'], ['2026-03-01', 'NO']] },
    { title: 'Periodic Reports', rows: [['Month', 'Delivered Liters'], ['Mar 2026', 35000]] },
    { title: 'UNICEF LTA Rates (Ref)', rows: [['Hub / FO', 'Destination', 'Water'], ['Aden FO', 'Aden', 1]] },
  ]);
  const parsedNativeV9 = await parseDeliveriesFromXlsxBytes({
    bytes: v9TemplateBytes,
    filename: 'WHO_Yemen_Water_Trucking_Budget_Breakdown-v9_2.xlsx',
    workspace: ws,
    quarantineInvalidRows: true,
  });
  assert.equal(parsedNativeV9.sourceSheet, 'Daily Delivery Log');
  assert.equal(parsedNativeV9.accepted.length, 2);
  assert.equal(parsedNativeV9.accepted[0].qtyLiters, 20000);
  assert.equal(parsedNativeV9.accepted[1].qtyLiters, 15000);

  // 3) Standalone Budget Breakdown / UNICEF LTA Rates (Ref) sheet accepted cleanly without throwing
  const budgetOnlyBytes = serializeWorkbookToXlsxBytes([
    {
      title: 'Budget Breakdown',
      rows: [['#', 'Health Facility', 'Monthly Liters'], [1, fac.name, 100000]],
    },
    { title: 'UNICEF LTA Rates (Ref)', rows: [['Hub / FO', 'Destination', 'Water'], ['Aden FO', 'Aden', 1]] },
  ]);
  const parsedBudgetOnly = await parseDeliveriesFromXlsxBytes({
    bytes: budgetOnlyBytes,
    filename: 'WHO_Yemen_Water_Trucking_Budget_Breakdown-v9_2.xlsx',
    workspace: ws,
    quarantineInvalidRows: true,
  });
  assert.equal(parsedBudgetOnly.sourceSheet, 'Budget Breakdown');
});

test('imports native WAC Subcontractor v1 workbook (Waybill & Trip Log with row-4 headers & Subcontractor Rate Card)', async () => {
  const ws = getWorkspace();
  const fac = ws.facilities[0];
  const subId = ws.subcontractors[1]?.subcontractorId ?? ws.subcontractors[0].subcontractorId;

  // 1) Round-trip exported subcontractor_template_v1_2 workbook
  const exportedV1 = buildSubcontractorV12WorkbookXlsx(ws, {
    role: 'vendor_admin',
    subcontractorId: subId,
    year: 2026,
  });
  const parsedExportedV1 = await parseAdapterDeliveriesXlsx({
    profile: 'subcontractor_template_v1_2',
    bytes: exportedV1.bytes,
    filename: 'WAC_Subcontractor_Water_Trucking_Template-v1.xlsx',
    workspace: ws,
    scope: { role: 'vendor_admin', subcontractorId: subId },
  });
  assert.equal(parsedExportedV1.sourceSheet, 'Waybill & Trip Log');
  assert.ok(parsedExportedV1.accepted.length > 0);

  // 2) Real WAC_Subcontractor_Water_Trucking_Template-v1 multi-row header layout (header on row 4!)
  const v1RealLayoutBytes = serializeWorkbookToXlsxBytes([
    { title: 'Executive Dashboard', rows: [['Metric', 'Value']] },
    { title: 'Subcontractor Rate Card', rows: [['#', 'Health Facility', 'Liters / Mo'], [1, fac.name, 100000]] },
    { title: 'Daily Delivery Log', rows: [['YEAR:', 2026]] },
    { title: 'Periodic Reports', rows: [['Month', 'Delivered Liters']] },
    {
      title: 'Waybill & Trip Log',
      rows: [
        ['', '', 'SUBCONTRACTOR WAYBILL, TRUCK & TRIP LOG'],
        ['', '', 'Attach scanned Waybills / Delivery Notes'],
        [''],
        [
          '#',
          'Delivery Date',
          'Waybill / DN Number',
          'Health Facility (Dropdown)',
          'Truck Plate Number',
          'Driver Name & Phone',
          'Qty Delivered (Liters)',
          'Chlorine (FRC mg/L)',
          'Tanker Clean? (Yes/No)',
          'Receiver Sign Status',
          'Remarks',
        ],
        [1, '2026-03-14', 'DN-260314-01', fac.name, 'ADN-9012', 'Saleh Naji +967770000001', 25000, 0.4, 'Yes', 'Signed', 'Delivered on time'],
        [2, '', '', '', '', '', '', '', '', '', ''],
      ],
    },
    { title: 'Year Calendar', rows: [['date', 'is_weekend'], ['2026-03-14', 'YES']] },
  ]);

  const parsedV1 = await parseDeliveriesFromXlsxBytes({
    bytes: v1RealLayoutBytes,
    filename: 'WAC_Subcontractor_Water_Trucking_Template-v1.xlsx',
    workspace: ws,
    subcontractorId: subId,
    quarantineInvalidRows: true,
  });
  assert.equal(parsedV1.sourceSheet, 'Waybill & Trip Log');
  assert.equal(parsedV1.accepted.length, 1);
  assert.equal(parsedV1.quarantined.length, 0);
  assert.equal(parsedV1.accepted[0].waybillNo, 'DN-260314-01');
  assert.equal(parsedV1.accepted[0].qtyLiters, 25000);
  assert.equal(parsedV1.accepted[0].frcMgL, 0.4);
  assert.equal(parsedV1.accepted[0].status, 'Verified');
  assert.equal(parsedV1.accepted[0].podSigned, true);
});

test('unrecognized workbook sheets emit clean UNSUPPORTED_WORKBOOK_SHEETS error and localized EN/AR copy without .Compliance typo', async () => {
  const ws = getWorkspace();
  const invalidBytes = serializeWorkbookToXlsxBytes([
    { title: 'Random Sheet', rows: [['Col1', 'Col2'], ['A', 'B']] },
  ]);

  await assert.rejects(
    async () =>
      parseDeliveriesFromXlsxBytes({
        bytes: invalidBytes,
        filename: 'invalid.xlsx',
        workspace: ws,
      }),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.ok(err.message.includes(UNSUPPORTED_WORKBOOK_SHEETS_CODE));
      assert.ok(err.message.includes('Budget Breakdown'));
      assert.ok(err.message.includes('Waybill & Trip Log'));
      assert.ok(err.message.includes('Waybill & FRC Compliance'));
      assert.ok(!err.message.includes('.Compliance'));
      return true;
    },
  );

  // Verify EN and AR localized messages exist and have zero .Compliance typo or edge period artifacts
  assert.ok(TRANSLATIONS.en['excel.unsupportedSheetsError'].includes('Budget Breakdown'));
  assert.ok(TRANSLATIONS.en['excel.unsupportedSheetsError'].includes('Waybill & Trip Log'));
  assert.ok(!TRANSLATIONS.en['excel.unsupportedSheetsError'].includes('.Compliance'));
  assert.ok(TRANSLATIONS.ar['excel.unsupportedSheetsError'].includes('Budget Breakdown'));
  assert.ok(TRANSLATIONS.ar['excel.unsupportedSheetsError'].includes('Waybill & Trip Log'));
  assert.ok(!TRANSLATIONS.ar['excel.unsupportedSheetsError'].includes('.Compliance'));
  for (const localeKey of ['en', 'ar'] as const) {
    for (const [k, val] of Object.entries(TRANSLATIONS[localeKey])) {
      if (!k.startsWith('excel.')) continue;
      assert.ok(!val.startsWith('.') && !val.endsWith('.'), `${localeKey}.${k} must not have leading/trailing period bidi artifacts`);
    }
  }
});

test('extracts Budget Breakdown facilities and Subcontractor Rate Card rows from template workbooks with 0 deliveries', async () => {
  const ws = getWorkspace();
  const v9TemplateWithZeroDeliveries = serializeWorkbookToXlsxBytes([
    { title: 'Executive Dashboard', rows: [['Metric', 'Value']] },
    {
      title: 'Budget Breakdown',
      rows: [
        ['', '', 'WHO YEMEN WATER TRUCKING'],
        ['', '', 'UNICEF LTA'],
        [''],
        [''],
        ['#', 'Items Description / Health Facility (WHO)', 'Hub / Destination', 'Monthly Quantity', '', 'Duration'],
        ['', '', '', 'Liter / Mo (WHO)', 'm3 / Mo', '', 'Total Liter', 'Total m3', 'KM Asphalt (WAC)'],
        [1, 'Aden-Sheikh Othman-Al-Sadaqa DTC', 'Aden FO | Aden', 100000, '', 3, '', '', 12, '', '', 0, '', '', 0],
        [2, 'Abyan-Zinjibar-Zinjibar Hospital', 'Aden FO | Abyan', 100000, '', 3, '', '', 10, '', '', 0, '', '', 0],
      ],
    },
    { title: 'Daily Delivery Log', rows: [['YEAR:', 2026], ['#', 'Health Facility']] },
    { title: 'Year Calendar', rows: [['date', 'is_weekend']] },
    { title: 'Periodic Reports', rows: [['Month', 'Delivered Liters']] },
    { title: 'UNICEF LTA Rates (Ref)', rows: [['Hub / FO', 'Destination', 'Water']] },
  ]);

  const parsedV9 = await parseDeliveriesFromXlsxBytes({
    bytes: v9TemplateWithZeroDeliveries,
    filename: 'WHO_Yemen_Water_Trucking_Budget_Breakdown-v9.xlsx',
    workspace: ws,
    quarantineInvalidRows: true,
  });
  assert.equal(parsedV9.sheetNames.length, 6);
  assert.equal(parsedV9.accepted.length, 0);
  assert.equal(parsedV9.budgetLines.length, 2);
  assert.equal(parsedV9.budgetLines[0].facilityName, 'Aden-Sheikh Othman-Al-Sadaqa DTC');
  assert.equal(parsedV9.budgetLines[0].hubDestination, 'Aden FO | Aden');
  assert.equal(parsedV9.budgetLines[0].monthlyLiters, 100000);
  assert.equal(parsedV9.budgetLines[0].kmAsphalt, 12);

  const v1TemplateWithZeroTrips = serializeWorkbookToXlsxBytes([
    { title: 'Executive Dashboard', rows: [['Metric', 'Value']] },
    {
      title: 'Subcontractor Rate Card',
      rows: [
        ['', '', 'SUBCONTRACTOR RATE CARD'],
        [''],
        [''],
        [''],
        ['#', 'Health Facility', 'Governorate / Area', 'Contracted Volume', '', '', 'Duration'],
        ['', '', '', 'Liters / Mo', 'm3 / Mo', 'Total Liters', '', 'Water Cost (USD/m3)', 'Asphalt', 'Non Asp.', 'Pumpy', 'KM Asphalt', 'KM Non'],
        [1, 'Aden-Sheikh Othman-Al-Sadaqa DTC', 'Aden', 100000, '', '', 3, 0.75, 0.5, 0.6, 0.7, 12, 0],
      ],
    },
    { title: 'Daily Delivery Log', rows: [['YEAR:', 2026]] },
    { title: 'Periodic Reports', rows: [['Month', 'Delivered Liters']] },
    { title: 'Waybill & Trip Log', rows: [['#', 'Delivery Date', 'Waybill / DN Number']] },
    { title: 'Year Calendar', rows: [['date', 'is_weekend']] },
  ]);

  const parsedV1 = await parseDeliveriesFromXlsxBytes({
    bytes: v1TemplateWithZeroTrips,
    filename: 'WAC_Subcontractor_Water_Trucking_Template-v1.xlsx',
    workspace: ws,
    quarantineInvalidRows: true,
  });
  assert.equal(parsedV1.sheetNames.length, 6);
  assert.equal(parsedV1.accepted.length, 0);
  assert.equal(parsedV1.subRateLines.length, 1);
  assert.equal(parsedV1.subRateLines[0].facilityName, 'Aden-Sheikh Othman-Al-Sadaqa DTC');
  assert.equal(parsedV1.subRateLines[0].waterRateUsdM3, 0.75);
});
