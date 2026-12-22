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
  const wac = datasets['wac-ye'];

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
  const wac = datasets['wac-ye'];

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
  const wac = datasets['wac-ye'];
  const demo = datasets.demo;

  // Exporting wac-ye workbook and attempting to import into demo workspace fails cleanly (zero cross-tenant bleed)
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
