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
  parseWorksheetXmlRows,
  readZipEntries,
  serializeWorkbookToXlsxBytes,
} from './excelWorkbook';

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
