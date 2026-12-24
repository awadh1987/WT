import assert from 'node:assert/strict';
import test from 'node:test';
import { createInitialTenantDatasets } from '../data/seedTenants';
import {
  buildFivePortalDatasetXlsx,
  getAllowedDatasetsForRole,
  parseFivePortalDatasetXlsx,
} from './excelFivePortal';
import {
  buildScopedFormRecords,
  canIssueFormF09,
  getAllowedFormsForRole,
} from './operationalForms';
import {
  parseWorksheetXmlRows,
  readZipEntries,
  serializeWorkbookToXlsxBytes,
} from './excelWorkbook';

function getWorkspace() {
  const datasets = createInitialTenantDatasets();
  return datasets['wac'];
}

async function readFirstSheetRows(bytes: Uint8Array): Promise<string[][]> {
  const entries = await readZipEntries(bytes);
  const sheetBytes = entries.get('xl/worksheets/sheet1.xml');
  assert.ok(sheetBytes, 'Expected xl/worksheets/sheet1.xml in exported .xlsx');
  const xml = new TextDecoder().decode(sheetBytes);
  return parseWorksheetXmlRows(xml, []);
}

test('F-01 to F-09 RBAC matrix enforces strict portal scoping', () => {
  const adminCodes = getAllowedFormsForRole('vendor_admin').map((f) => f.code);
  assert.equal(adminCodes.length, 9);

  const subCodes = getAllowedFormsForRole('subcontractor_portal').map((f) => f.code);
  assert.ok(subCodes.includes('F-01'));
  assert.ok(subCodes.includes('F-04'));
  assert.ok(subCodes.includes('F-05'));
  assert.ok(!subCodes.includes('F-02'));
  assert.ok(!subCodes.includes('F-09'), 'Subcontractor must never view F-09 client invoice');

  const sourceCodes = getAllowedFormsForRole('water_source_portal').map((f) => f.code);
  assert.deepEqual(sourceCodes, ['F-02', 'F-05']);

  const clientCodes = getAllowedFormsForRole('client_portal').map((f) => f.code);
  assert.ok(clientCodes.includes('F-06'));
  assert.ok(clientCodes.includes('F-09'));
  assert.ok(!clientCodes.includes('F-01'));
  assert.ok(!clientCodes.includes('F-04'));

  const benCodes = getAllowedFormsForRole('beneficiary_portal').map((f) => f.code);
  assert.deepEqual(benCodes, ['F-03', 'F-06', 'F-08']);
});

test('canIssueFormF09 blocks unconfirmed receipts, locked green-light, and broken seals', () => {
  const ws = getWorkspace();
  const baseTrip = ws.dispatchTrips![0];

  const unconfirmed = canIssueFormF09({
    ...baseTrip,
    beneficiaryStatus: 'pending',
    clientInvoiceGreenLight: 'green_lit',
    sealsIntact: true,
  });
  assert.equal(unconfirmed.eligible, false);
  assert.match(unconfirmed.reasons.join(' '), /beneficiary/i);

  const locked = canIssueFormF09({
    ...baseTrip,
    beneficiaryStatus: 'confirmed',
    clientInvoiceGreenLight: 'locked',
    sealsIntact: true,
  });
  assert.equal(locked.eligible, false);
  assert.match(locked.reasons.join(' '), /green-light/i);

  const brokenSeal = canIssueFormF09({
    ...baseTrip,
    beneficiaryStatus: 'confirmed',
    clientInvoiceGreenLight: 'green_lit',
    sealsIntact: false,
  });
  assert.equal(brokenSeal.eligible, false);
  assert.match(brokenSeal.reasons.join(' '), /seal/i);

  const eligible = canIssueFormF09({
    ...baseTrip,
    beneficiaryStatus: 'confirmed',
    clientInvoiceGreenLight: 'green_lit',
    sealsIntact: true,
  });
  assert.equal(eligible.eligible, true);
  assert.equal(eligible.reasons.length, 0);
});

test('buildScopedFormRecords strips forbidden counterparty fields per role', () => {
  const ws = getWorkspace();
  const clientId = ws.clients[0].clientId;
  const subId = ws.subcontractors[1]?.subcontractorId ?? ws.subcontractors[0].subcontractorId;
  const sourceId = ws.waterSources![0].id;
  const beneficiaryId = ws.facilities[0].id;

  const clientRecords = buildScopedFormRecords(ws, { role: 'client_portal', clientId });
  for (const s of clientRecords.sources) {
    assert.equal('ownerName' in s, false);
    assert.equal('costPerM3Usd' in s, false);
  }
  for (const t of clientRecords.trips) {
    assert.equal('subcontractorId' in t, false);
    assert.equal('subJobRef' in t, false);
    assert.equal('driverName' in t, false);
  }
  for (const st of clientRecords.settlements) {
    assert.equal('subcontractorId' in st, false);
    assert.equal('subcontractorAmountUsd' in st, false);
    assert.equal('grossMarginUsd' in st, false);
  }

  const subRecords = buildScopedFormRecords(ws, { role: 'subcontractor_portal', subcontractorId: subId });
  assert.equal(subRecords.f09Trips.length, 0);
  for (const t of subRecords.trips) {
    assert.equal('clientId' in t, false);
    assert.equal('contractId' in t, false);
    assert.equal('clientWaybillRef' in t, false);
  }
  for (const st of subRecords.settlements) {
    assert.equal('clientId' in st, false);
    assert.equal('clientAmountUsd' in st, false);
    assert.equal('grossMarginUsd' in st, false);
  }

  const srcRecords = buildScopedFormRecords(ws, { role: 'water_source_portal', sourceId });
  assert.equal(srcRecords.plans.length, 0);
  assert.equal(srcRecords.settlements.length, 0);
  for (const t of srcRecords.trips) {
    assert.equal('clientId' in t, false);
    assert.equal('beneficiaryName' in t, false);
  }

  const benRecords = buildScopedFormRecords(ws, { role: 'beneficiary_portal', beneficiaryId });
  assert.equal(benRecords.settlements.length, 0);
  assert.equal(benRecords.f09Trips.length, 0);
  for (const p of benRecords.plans) {
    assert.equal('contractId' in p, false);
    assert.equal('subcontractorId' in p, false);
  }
});

test('5-portal Excel exports redact forbidden columns and quarantine malformed imports', async () => {
  const ws = getWorkspace();
  const clientId = ws.clients[0].clientId;
  const subId = ws.subcontractors[1]?.subcontractorId ?? ws.subcontractors[0].subcontractorId;
  const sourceId = ws.waterSources![0].id;
  const beneficiaryId = ws.facilities[0].id;

  // Verify dataset RBAC matrix
  assert.deepEqual(getAllowedDatasetsForRole('subcontractor_portal'), ['settlement_ledger']);
  assert.deepEqual(getAllowedDatasetsForRole('water_source_portal'), ['water_quality_tests']);
  assert.deepEqual(getAllowedDatasetsForRole('beneficiary_portal'), ['monthly_plans']);

  // Denied dataset export throws HTTP 403
  assert.throws(
    () =>
      buildFivePortalDatasetXlsx(ws, 'monthly_plans', {
        role: 'subcontractor_portal',
        subcontractorId: subId,
      }),
    /403/,
  );

  // Client settlement export must NOT contain subcontractor/margin columns
  const clientSettlement = buildFivePortalDatasetXlsx(ws, 'settlement_ledger', {
    role: 'client_portal',
    clientId,
  });
  const clRows = await readFirstSheetRows(clientSettlement.bytes);
  assert.ok(!clRows[0].includes('subcontractor_id'));
  assert.ok(!clRows[0].includes('subcontractor_amount_usd'));
  assert.ok(!clRows[0].includes('gross_margin_usd'));

  // Subcontractor settlement export must NOT contain client/margin columns
  const subSettlement = buildFivePortalDatasetXlsx(ws, 'settlement_ledger', {
    role: 'subcontractor_portal',
    subcontractorId: subId,
  });
  const subRows = await readFirstSheetRows(subSettlement.bytes);
  assert.ok(!subRows[0].includes('client_id'));
  assert.ok(!subRows[0].includes('client_amount_usd'));
  assert.ok(!subRows[0].includes('gross_margin_usd'));

  // Source water quality export must NOT contain client_id or contract_id
  const srcTests = buildFivePortalDatasetXlsx(ws, 'water_quality_tests', {
    role: 'water_source_portal',
    sourceId,
  });
  const srcRows = await readFirstSheetRows(srcTests.bytes);
  assert.ok(!srcRows[0].includes('client_id'));
  assert.ok(!srcRows[0].includes('contract_id'));

  // Beneficiary monthly plans export must NOT contain client_id, contract_id, or subcontractor_id
  const benPlans = buildFivePortalDatasetXlsx(ws, 'monthly_plans', {
    role: 'beneficiary_portal',
    beneficiaryId,
  });
  const benRows = await readFirstSheetRows(benPlans.bytes);
  assert.ok(!benRows[0].includes('client_id'));
  assert.ok(!benRows[0].includes('contract_id'));
  assert.ok(!benRows[0].includes('assigned_subcontractor_id'));

  // Import quarantine: monthly_plans with 1 valid + 1 bad month + 1 unknown facility + 1 cross-client facility
  const ownFac = ws.facilities.find((f) => f.clientId === clientId)!;
  const otherFac = ws.facilities.find((f) => f.clientId !== clientId);
  const planSheetBytes = serializeWorkbookToXlsxBytes([
    {
      title: 'Monthly Plans',
      rows: [
        ['month_yyyy_mm', 'beneficiary_id', 'target_liters', 'status'],
        ['2026-12', ownFac.id, 120000, 'approved'],
        ['2026/12', ownFac.id, 120000, 'approved'],
        ['2026-12', 99999, 120000, 'approved'],
        ...(otherFac ? [['2026-12', otherFac.id, 50000, 'approved']] : []),
      ],
    },
  ]);

  const planRes = await parseFivePortalDatasetXlsx({
    bytes: planSheetBytes,
    dataset: 'monthly_plans',
    workspace: ws,
    scope: { role: 'client_portal', clientId },
  });
  assert.equal(planRes.accepted.length, 1);
  assert.equal(planRes.quarantined.length, otherFac ? 3 : 2);
  const codes = planRes.quarantined.map((q) => q.errorCode);
  assert.ok(codes.includes('INVALID_MONTH'));
  assert.ok(codes.includes('UNKNOWN_FACILITY'));
  if (otherFac) {
    assert.ok(codes.includes('UNAUTHORIZED_SCOPE'));
  }

  // Import quarantine: water_quality_tests with 1 valid + 1 out-of-spec FRC + 1 unauthorized source
  const labSheetBytes = serializeWorkbookToXlsxBytes([
    {
      title: 'Water Quality Tests',
      rows: [
        ['source_id', 'ph', 'turbidity_ntu', 'frc_mg_l', 'fecal_coliform_cfu', 'lab_name', 'certificate_ref'],
        [sourceId, 7.2, 1.1, 0.35, 0, 'Central Lab', 'CERT-OK-01'],
        [sourceId, 7.2, 1.1, 1.8, 0, 'Central Lab', 'CERT-BAD-FRC'],
        ['src-other-999', 7.2, 1.1, 0.35, 0, 'Central Lab', 'CERT-IDOR'],
      ],
    },
  ]);

  const labRes = await parseFivePortalDatasetXlsx({
    bytes: labSheetBytes,
    dataset: 'water_quality_tests',
    workspace: ws,
    scope: { role: 'water_source_portal', sourceId },
  });
  assert.equal(labRes.accepted.length, 1);
  assert.equal(labRes.quarantined.length, 2);
  assert.ok(labRes.quarantined.some((q) => q.errorCode === 'LAB_OUT_OF_SPEC'));
  assert.ok(labRes.quarantined.some((q) => q.errorCode === 'UNAUTHORIZED_SCOPE'));
});
