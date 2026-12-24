import assert from 'node:assert/strict';
import test from 'node:test';
import { createInitialTenantDatasets } from '../data/seedTenants';
import {
  buildSubcontractorWorkbookXlsx,
  buildWhoClientWorkbookXlsx,
  parseDeliveriesFromXlsxBytes,
  sanitizeExcelCellText,
} from './excelWorkbook';

test('WHO Client v9 .xlsx export and round-trip re-import preserves deliveries and enforces RBAC', async () => {
  const datasets = createInitialTenantDatasets();
  const wac = datasets['wac'];

  // Admin export includes all 6 sheets including Gross Margin
  const adminExport = buildWhoClientWorkbookXlsx(wac, 'wac_admin', 2026);
  assert.equal(adminExport.bytes[0], 0x50);
  assert.equal(adminExport.bytes[1], 0x4b);
  assert.deepEqual(adminExport.sheetNames, [
    'Executive Summary',
    'Facilities & Budget',
    'LTA Rates (LRPS-9176019)',
    '365-Day Delivery Matrix',
    'Waybill & FRC Log',
    'Client Invoices',
  ]);
  const adminXml = new TextDecoder().decode(adminExport.bytes);
  assert.ok(adminXml.includes('Gross Margin (USD)'));
  assert.ok(adminXml.includes('LRPS-9176019'));

  // Client export strictly excludes Gross Margin & Subcontractor costs
  const clientExport = buildWhoClientWorkbookXlsx(wac, 'client_who', 2026);
  const clientXml = new TextDecoder().decode(clientExport.bytes);
  assert.equal(clientXml.includes('Gross Margin (USD)'), false);
  assert.equal(clientXml.includes('Subcontractor Fleet Cost'), false);

  // Subcontractor blocked from exporting WHO Client workbook
  assert.throws(() => buildWhoClientWorkbookXlsx(wac, 'subcontractor', 2026), /403/);

  // Round-trip re-import of exported .xlsx parses every seeded delivery cleanly
  const parsed = await parseDeliveriesFromXlsxBytes({
    bytes: adminExport.bytes,
    filename: adminExport.filename,
    workspace: wac,
  });
  assert.equal(parsed.sourceSheet, 'Waybill & FRC Log');
  assert.equal(parsed.deliveries.length, wac.deliveries.length);
  assert.equal(parsed.deliveries[0].waybillNo, wac.deliveries[0].waybillNo);
});

test('Subcontractor v1 .xlsx export strictly excludes LTA rates, client invoices, and margins', async () => {
  const datasets = createInitialTenantDatasets();
  const wac = datasets['wac'];

  const subExport = buildSubcontractorWorkbookXlsx(wac, 'subcontractor', 2026);
  assert.deepEqual(subExport.sheetNames, [
    'Subcontractor Rate Card',
    '365-Day Delivery Matrix',
    'Waybill & FRC Compliance',
    'Subcontractor Invoices',
  ]);
  const subXml = new TextDecoder().decode(subExport.bytes);
  assert.equal(subXml.includes('LRPS-9176019'), false);
  assert.equal(subXml.includes('Gross Margin'), false);
  assert.equal(subXml.includes('WAC-WHO-202601-001'), false);

  // Client blocked from exporting Subcontractor workbook
  assert.throws(() => buildSubcontractorWorkbookXlsx(wac, 'client_who', 2026), /403/);

  // Round-trip import succeeds
  const parsed = await parseDeliveriesFromXlsxBytes({
    bytes: subExport.bytes,
    filename: subExport.filename,
    workspace: wac,
  });
  assert.equal(parsed.sourceSheet, 'Waybill & FRC Compliance');
  assert.equal(parsed.deliveries.length, wac.deliveries.length);
});

test('Excel sanitizer neutralizes formula injection and import rejects cross-tenant or macro files', async () => {
  assert.equal(sanitizeExcelCellText('=SUM(A1:A5)'), "'=SUM(A1:A5)");
  assert.equal(sanitizeExcelCellText('+CMD|calc'), "'+CMD|calc");
  assert.equal(sanitizeExcelCellText('Normal Facility'), 'Normal Facility');

  const datasets = createInitialTenantDatasets();
  const wac = datasets['wac'];
  const demo = datasets.demo;

  // Exporting wac workbook and attempting to import into demo workspace fails cleanly (zero cross-tenant bleed)
  const wacExport = buildWhoClientWorkbookXlsx(wac, 'wac_admin', 2026);
  await assert.rejects(
    () =>
      parseDeliveriesFromXlsxBytes({
        bytes: wacExport.bytes,
        filename: wacExport.filename,
        workspace: demo,
      }),
    /not found in this tenant workspace/,
  );

  // Reject .xlsm macro filename
  await assert.rejects(
    () =>
      parseDeliveriesFromXlsxBytes({
        bytes: wacExport.bytes,
        filename: 'macros.xlsm',
        workspace: wac,
      }),
    /Only \.xlsx/,
  );
});

test('Client- and vendor-agnostic workbook exports support arbitrary clients and subcontractors', async () => {
  const {
    buildClientBudgetWorkbookXlsx,
    mapWorkbookHeaders,
    normalizeExcelDate,
    normalizeHeaderKey,
  } = await import('./excelWorkbook');

  const datasets = createInitialTenantDatasets();
  const wac = datasets['wac'];
  const unicef = wac.clients.find((c) => c.clientCode === 'UNICEF');
  const secondVendor = wac.subcontractors.find((s) => s.vendorCode !== 'WAC');
  assert.ok(unicef, 'Expected seeded UNICEF client');
  assert.ok(secondVendor, 'Expected a second seeded subcontractor');

  const unicefExport = buildClientBudgetWorkbookXlsx(wac, 'wac_admin', {
    clientCode: unicef.clientCode,
    year: 2026,
  });
  assert.ok(unicefExport.filename.toLowerCase().includes('unicef'));
  assert.equal(unicefExport.bytes[0], 0x50);

  const vendorExport = buildSubcontractorWorkbookXlsx(wac, 'wac_admin', {
    vendorCode: secondVendor.vendorCode,
    year: 2026,
  });
  assert.ok(vendorExport.filename.toLowerCase().includes(secondVendor.vendorCode.toLowerCase()));
  assert.deepEqual(vendorExport.sheetNames, [
    'Subcontractor Rate Card',
    '365-Day Delivery Matrix',
    'Waybill & FRC Compliance',
    'Subcontractor Invoices',
  ]);

  // Tolerant header matching maps legacy WHO/UNICEF/WAC labels to canonical keys
  assert.equal(normalizeHeaderKey('  WHO Rate ($/m3) '), 'who_rate_usd_m3');
  const headerMap = mapWorkbookHeaders([
    'Date',
    'Facility Code',
    'Delivered m3',
    'WHO Rate ($/m3)',
    'WAC Rate',
    'Waybill No',
    'FRC (ppm)',
    'PoD Signed',
  ]);
  assert.equal(headerMap.delivery_date, 0);
  assert.equal(headerMap.facility_code, 1);
  assert.equal(headerMap.delivered_m3, 2);
  assert.equal(headerMap.client_unit_rate_usd, 3);
  assert.equal(headerMap.cost_rate_usd, 4);
  assert.equal(headerMap.waybill_no, 5);
  assert.equal(headerMap.frc_chlorine_ppm, 6);
  assert.equal(headerMap.pod_signed, 7);

  const unicefHeaderMap = mapWorkbookHeaders(['UNICEF Rate', 'Vendor Cost Rate']);
  assert.equal(unicefHeaderMap.client_unit_rate_usd, 0);
  assert.equal(unicefHeaderMap.cost_rate_usd, 1);

  // Date normalization handles Excel serials, DD/MM/YYYY, MM/DD/YYYY (day>12), YYYY/MM/DD, ISO, and invalid strings
  assert.equal(normalizeExcelDate(46054), '2026-02-01');
  assert.equal(normalizeExcelDate('05/02/2026'), '2026-02-05');
  assert.equal(normalizeExcelDate('02/25/2026'), '2026-02-25');
  assert.equal(normalizeExcelDate('2026/02/05'), '2026-02-05');
  assert.equal(normalizeExcelDate('2026-02-05T14:30:00Z'), '2026-02-05');
  assert.equal(normalizeExcelDate('not-a-date'), null);
});

test('Quarantine mode returns accepted and rejected rows with explicit error reasons', async () => {
  const datasets = createInitialTenantDatasets();
  const wac = datasets['wac'];
  const demo = datasets.demo;

  const wacExport = buildWhoClientWorkbookXlsx(wac, 'wac_admin', 2026);
  const report = await parseDeliveriesFromXlsxBytes({
    bytes: wacExport.bytes,
    filename: wacExport.filename,
    workspace: demo,
    quarantineInvalidRows: true,
  });
  assert.equal(report.accepted.length, 0);
  assert.equal(report.deliveries.length, 0);
  assert.ok(report.quarantined.length > 0);
  assert.ok(report.quarantined[0].reason.length > 0);
  assert.ok(report.quarantined[0].errorCode.length > 0);
});
