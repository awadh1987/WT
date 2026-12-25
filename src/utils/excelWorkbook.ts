import { LTA_RATES_28 } from '../data/phase1Schema';
import { DailyDelivery, PortalRole, TenantWorkspaceData } from '../types/erp';
import {
  build365DayCalendar,
  calculateExecutiveKpis,
  calculateFacilityContractBudgetUsd,
  getFacilityLtaUnitRate,
  getFacilitySubUnitRate,
} from './erpLogic';

const MAX_XLSX_BYTES = 10 * 1024 * 1024; // 10 MB
const FORMULA_PREFIXES = new Set(['=', '+', '-', '@', '\t', '\r']);
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const YMD_SLASH_RE = /^(\d{4})[./-](\d{1,2})[./-](\d{1,2})$/;
const DMY_DATE_RE = /^(\d{1,2})[./-](\d{1,2})[./-](\d{4})$/;

const HEADER_ALIASES: Record<string, string[]> = {
  delivery_date: ['delivery_date', 'date', 'dispatch_date', 'trip_date', 'log_date'],
  facility_id: ['facility_id', 'site_id', 'id'],
  facility_code: ['facility_code', 'site_code', 'hf_code'],
  facility_name: [
    'facility_name',
    'health_facility',
    'health_facility_dropdown',
    'health_facility_from_budget',
    'health_facility_from_rate_card',
    'facility',
    'site_name',
    'hf_name',
  ],
  qty_liters: [
    'qty_liters',
    'qty_delivered_liters',
    'qty_delivered',
    'quantity_liters',
    'liters',
    'delivered_liters',
    'volume_liters',
  ],
  delivered_m3: ['delivered_m3', 'actual_m3', 'qty_m3', 'volume_m3', 'actual_delivered_m3'],
  planned_m3: ['planned_m3', 'target_m3', 'daily_target_m3'],
  trip_count: ['trip_count', 'trips', 'loads', 'no_of_trips'],
  waybill_no: [
    'waybill_no',
    'waybill_dn_number',
    'waybill_dn_no',
    'job_ref',
    'client_waybill_ref',
    'waybill',
    'wb_no',
    'delivery_note',
    'delivery_note_ref',
  ],
  truck_plate: ['truck_plate', 'truck_plate_number', 'plate_no', 'vehicle_plate', 'tanker_plate', 'truck_no'],
  driver_name: ['driver_name', 'driver_name_phone', 'driver_name_and_phone', 'driver'],
  frc_chlorine_ppm: [
    'frc_chlorine_ppm',
    'frc_chlorine_mg_l',
    'chlorine_frc',
    'chlorine',
    'frc_mg_l',
    'frc',
    'chlorine_ppm',
    'free_residual_chlorine',
    'frc_ppm',
  ],
  tanker_clean: ['tanker_clean', 'tanker_clean_yes_no', 'clean_tanker', 'hygiene_ok', 'tanker_hygiene'],
  pod_signed: ['pod_signed', 'pod', 'signed_pod', 'proof_of_delivery'],
  status: ['status', 'receiver_sign_status', 'verification_status', 'who_status', 'client_status'],
  remarks: ['remarks', 'notes', 'comments'],
  client_unit_rate_usd: [
    'client_unit_rate_usd',
    'client_rate',
    'client_rate_usd',
    'client_unit_rate',
    'lta_rate',
    'lta_unit_rate_m3',
    'lta_unit_rate_usd_m3',
    'rate_usd_m3',
    'who_rate',
    'unicef_rate',
    'wfp_rate',
    'iom_rate',
  ],
  cost_rate_usd: [
    'cost_rate_usd',
    'subcontractor_rate',
    'vendor_rate',
    'agreed_fleet_rate_m3',
    'agreed_fleet_rate_usd_m3',
    'fleet_rate',
    'wac_rate',
    'cost_rate',
  ],
  rate_type: ['rate_type', 'billing_basis', 'unit_basis'],
  rate_code: ['rate_code', 'assigned_rate_code', 'lta_code'],
  vendor_code: ['vendor_code', 'subcontractor_code'],
  vendor_name: ['vendor_name', 'subcontractor', 'subcontractor_name', 'company_name'],
  client_code: ['client_code', 'donor_code'],
  client_name: ['client_name', 'donor_name', 'client'],
};

const HEADER_LOOKUP = new Map<string, string>();
for (const [canonical, aliases] of Object.entries(HEADER_ALIASES)) {
  for (const alias of aliases) {
    HEADER_LOOKUP.set(alias, canonical);
  }
}

export function normalizeHeaderKey(rawHeader: unknown): string {
  if (rawHeader === null || rawHeader === undefined) return '';
  return String(rawHeader)
    .trim()
    .toLowerCase()
    .replace(/\$\/m3/g, ' usd m3 ')
    .replace(/\(\$\/m3\)/g, ' usd m3 ')
    .replace(/\(mg\/l\)/g, ' ')
    .replace(/\(ppm\)/g, ' ')
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

export function mapWorkbookHeaders(headerRow: unknown[]): Record<string, number> {
  const mapping: Record<string, number> = {};
  for (let i = 0; i < headerRow.length; i++) {
    const norm = normalizeHeaderKey(headerRow[i]);
    if (!norm) continue;
    const direct = HEADER_LOOKUP.get(norm);
    if (direct && mapping[direct] === undefined) {
      mapping[direct] = i;
      continue;
    }
    if (norm.endsWith('_rate') || norm.endsWith('_rate_usd_m3')) {
      if (/subcontractor|vendor|fleet|cost|wac/.test(norm)) {
        if (mapping.cost_rate_usd === undefined) mapping.cost_rate_usd = i;
      } else if (/client|lta|who|unicef|wfp|iom|donor/.test(norm)) {
        if (mapping.client_unit_rate_usd === undefined) mapping.client_unit_rate_usd = i;
      }
    }
  }
  return mapping;
}

function isValidYmd(yr: number, mo: number, dy: number): string | null {
  if (mo < 1 || mo > 12 || dy < 1 || dy > 31 || yr < 1970 || yr > 2100) return null;
  const dt = new Date(Date.UTC(yr, mo - 1, dy));
  if (dt.getUTCFullYear() !== yr || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== dy) {
    return null;
  }
  return dt.toISOString().slice(0, 10);
}

export function normalizeExcelDate(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 1 && raw <= 100000) {
    const dt = new Date(Date.UTC(1899, 11, 30) + Math.floor(raw) * 86400000);
    return Number.isNaN(dt.getTime()) ? null : dt.toISOString().slice(0, 10);
  }
  const text = String(raw).trim();
  if (!text) return null;

  if (/^\d{5}(\.\d+)?$/.test(text)) {
    const serial = Math.floor(Number(text));
    if (serial >= 1 && serial <= 100000) {
      const dt = new Date(Date.UTC(1899, 11, 30) + serial * 86400000);
      return Number.isNaN(dt.getTime()) ? null : dt.toISOString().slice(0, 10);
    }
  }

  const head = text.slice(0, 10);
  if (ISO_DATE_RE.test(head)) {
    const [y, m, d] = head.split('-').map(Number);
    return isValidYmd(y, m, d);
  }

  const ymd = YMD_SLASH_RE.exec(text);
  if (ymd) {
    return isValidYmd(Number(ymd[1]), Number(ymd[2]), Number(ymd[3]));
  }

  const dmy = DMY_DATE_RE.exec(text);
  if (dmy) {
    const a = Number(dmy[1]);
    const b = Number(dmy[2]);
    const yr = Number(dmy[3]);
    const [dy, mo] = b > 12 && a <= 12 ? [b, a] : [a, b];
    return isValidYmd(yr, mo, dy);
  }

  return null;
}

export interface WorkbookValidationRowError {
  row: number;
  reason: string;
  errorCode: string;
}

export interface ParsedBudgetLineRow {
  row: number;
  facilityName: string;
  hubDestination: string;
  monthlyLiters: number;
  durationMonths: number;
  kmAsphalt: number;
  kmNonAsphalt: number;
  kmPumpy: number;
}

export interface ParsedSubRateLineRow {
  row: number;
  facilityName: string;
  governorateArea: string;
  assignedMonthlyLiters: number;
  durationMonths: number;
  waterRateUsdM3: number;
  asphaltRateUsdKm: number;
  nonAsphaltRateUsdKm: number;
  pumpyRateUsdKm: number;
  kmAsphalt: number;
  kmNonAsphalt: number;
  kmPumpy: number;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8');

// Precomputed IEEE 802.3 CRC32 table for valid PKZIP (.xlsx) generation
const CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let j = 0; j < 8; j++) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC32_TABLE[i] = c >>> 0;
}

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function xmlEscape(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function xmlUnescape(str: string): string {
  return str
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&gt;/g, '>')
    .replace(/&lt;/g, '<')
    .replace(/&amp;/g, '&');
}

export function sanitizeExcelCellText(value: unknown): string {
  if (value === null || value === undefined) return '';
  const text = String(value).trim();
  if (text.length > 0 && FORMULA_PREFIXES.has(text[0])) {
    return `'${text}`;
  }
  return text;
}

function colIndexToLetter(colIdx: number): string {
  let n = colIdx;
  let result = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    result = String.fromCharCode(65 + rem) + result;
    n = Math.floor((n - 1) / 26);
  }
  return result;
}

function colLetterToIndex(letters: string): number {
  let idx = 0;
  for (let i = 0; i < letters.length; i++) {
    idx = idx * 26 + (letters.charCodeAt(i) - 64);
  }
  return idx;
}

export interface SheetPayload {
  title: string;
  rows: (string | number | boolean | null | undefined)[][];
  formulaCells?: Set<string>; // "r:c" 1-based
  protectLocked?: boolean;
}

function buildZipStore(entries: { name: string; data: Uint8Array }[]): Uint8Array {
  const localChunks: Uint8Array[] = [];
  const centralChunks: Uint8Array[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = textEncoder.encode(entry.name);
    const checksum = crc32(entry.data);
    const size = entry.data.length;

    const localHeader = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(localHeader.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0, true);
    lv.setUint16(8, 0, true); // STORE
    lv.setUint16(10, 0, true);
    lv.setUint16(12, 0, true);
    lv.setUint32(14, checksum, true);
    lv.setUint32(18, size, true);
    lv.setUint32(22, size, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true);
    localHeader.set(nameBytes, 30);

    localChunks.push(localHeader, entry.data);

    const centralHeader = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(centralHeader.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0, true);
    cv.setUint16(10, 0, true); // STORE
    cv.setUint16(12, 0, true);
    cv.setUint16(14, 0, true);
    cv.setUint32(16, checksum, true);
    cv.setUint32(20, size, true);
    cv.setUint32(24, size, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true);
    cv.setUint16(32, 0, true);
    cv.setUint16(34, 0, true);
    cv.setUint16(36, 0, true);
    cv.setUint32(38, 0, true);
    cv.setUint32(42, offset, true);
    centralHeader.set(nameBytes, 46);

    centralChunks.push(centralHeader);
    offset += localHeader.length + size;
  }

  const centralDirSize = centralChunks.reduce((sum, c) => sum + c.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, centralDirSize, true);
  ev.setUint32(16, offset, true);
  ev.setUint16(20, 0, true);

  const totalLen = offset + centralDirSize + eocd.length;
  const output = new Uint8Array(totalLen);
  let cursor = 0;
  for (const chunk of localChunks) {
    output.set(chunk, cursor);
    cursor += chunk.length;
  }
  for (const chunk of centralChunks) {
    output.set(chunk, cursor);
    cursor += chunk.length;
  }
  output.set(eocd, cursor);
  return output;
}

export function serializeWorkbookToXlsxBytes(sheets: SheetPayload[]): Uint8Array {
  const entries: { name: string; data: Uint8Array }[] = [];

  const overrides = sheets
    .map(
      (_, idx) =>
        `<Override PartName="/xl/worksheets/sheet${idx + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`,
    )
    .join('');

  entries.push({
    name: '[Content_Types].xml',
    data: textEncoder.encode(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
        `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
        `<Default Extension="xml" ContentType="application/xml"/>` +
        `<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>` +
        `<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>` +
        `${overrides}</Types>`,
    ),
  });

  entries.push({
    name: '_rels/.rels',
    data: textEncoder.encode(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
        `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>` +
        `</Relationships>`,
    ),
  });

  const sheetNodes = sheets
    .map(
      (s, idx) =>
        `<sheet name="${xmlEscape(s.title.slice(0, 31))}" sheetId="${idx + 1}" r:id="rId${idx + 1}"/>`,
    )
    .join('');

  entries.push({
    name: 'xl/workbook.xml',
    data: textEncoder.encode(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ` +
        `xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">` +
        `<sheets>${sheetNodes}</sheets></workbook>`,
    ),
  });

  const relNodes =
    sheets
      .map(
        (_, idx) =>
          `<Relationship Id="rId${idx + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${idx + 1}.xml"/>`,
      )
      .join('') +
    `<Relationship Id="rId${sheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>`;

  entries.push({
    name: 'xl/_rels/workbook.xml.rels',
    data: textEncoder.encode(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
        `${relNodes}</Relationships>`,
    ),
  });

  entries.push({
    name: 'xl/styles.xml',
    data: textEncoder.encode(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
        `<fonts count="1"><font><sz val="10"/><name val="Calibri"/></font></fonts>` +
        `<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>` +
        `<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>` +
        `<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>` +
        `<cellXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/></cellXfs>` +
        `</styleSheet>`,
    ),
  });

  sheets.forEach((spec, idx) => {
    const rowXml: string[] = [];
    for (let r = 0; r < spec.rows.length; r++) {
      const row = spec.rows[r];
      const cellXml: string[] = [];
      for (let c = 0; c < row.length; c++) {
        const val = row[c];
        if (val === null || val === undefined || val === '') continue;
        const ref = `${colIndexToLetter(c + 1)}${r + 1}`;
        const isFormula = spec.formulaCells?.has(`${r + 1}:${c + 1}`);
        if (isFormula && typeof val === 'string' && val.startsWith('=')) {
          cellXml.push(`<c r="${ref}"><f>${xmlEscape(val.slice(1))}</f></c>`);
        } else if (typeof val === 'boolean') {
          cellXml.push(`<c r="${ref}" t="b"><v>${val ? 1 : 0}</v></c>`);
        } else if (typeof val === 'number' && Number.isFinite(val)) {
          cellXml.push(`<c r="${ref}"><v>${val}</v></c>`);
        } else {
          cellXml.push(
            `<c r="${ref}" t="inlineStr"><is><t>${xmlEscape(sanitizeExcelCellText(val))}</t></is></c>`,
          );
        }
      }
      if (cellXml.length > 0) {
        rowXml.push(`<row r="${r + 1}">${cellXml.join('')}</row>`);
      }
    }
    const protection = spec.protectLocked ? `<sheetProtection sheet="1"/>` : '';
    entries.push({
      name: `xl/worksheets/sheet${idx + 1}.xml`,
      data: textEncoder.encode(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
          `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
          `<sheetData>${rowXml.join('')}</sheetData>${protection}</worksheet>`,
      ),
    });
  });

  return buildZipStore(entries);
}

// ---------------------------------------------------------------------------
// Export Builders: Client Budget Workbook & Subcontractor Workbook (Generic)
// ---------------------------------------------------------------------------

export interface ClientBudgetExportOptions {
  year?: number;
  clientId?: string;
  contractId?: string;
  clientCode?: string;
}

export function buildClientBudgetWorkbookXlsx(
  workspace: TenantWorkspaceData,
  role: PortalRole,
  options: ClientBudgetExportOptions = {},
): { filename: string; bytes: Uint8Array; sheetNames: string[] } {
  if (role === 'subcontractor') {
    throw new Error('HTTP 403 Forbidden: Subcontractor role cannot export Client Budget workbooks.');
  }
  const year = options.year ?? 2026;
  const includeMargins = role === 'wac_admin';

  const matchedClient = workspace.clients.find(
    (c) =>
      (options.clientId && c.clientId === options.clientId) ||
      (options.clientCode && c.clientCode.toLowerCase() === options.clientCode.toLowerCase()),
  );
  const clientId = options.clientId ?? matchedClient?.clientId;
  const contractId = options.contractId;

  const facilities = workspace.facilities.filter(
    (f) =>
      (!clientId || f.clientId === clientId) &&
      (!contractId || f.contractId === contractId),
  );
  const deliveries = workspace.deliveries.filter(
    (d) =>
      (!clientId || d.clientId === clientId) &&
      (!contractId || d.contractId === contractId),
  );
  const clientInvoices = workspace.clientInvoices.filter(
    (inv) =>
      (!clientId || inv.clientId === clientId) &&
      (!contractId || inv.contractId === contractId),
  );
  const kpis = calculateExecutiveKpis({
    facilities,
    deliveries,
    subcontractorRates: workspace.subcontractorRates,
    clientInvoices,
    contracts: workspace.contracts,
    clientId,
    contractId,
  });

  const clientLabel = matchedClient?.clientName ?? 'All Clients';
  const summaryRows: (string | number)[][] = [
    ['Metric', 'Value', 'Notes'],
    ['Organization', workspace.branding.displayName, workspace.info.subdomain ?? ''],
    ['Client Scope', clientLabel, matchedClient?.clientCode ?? 'MULTI-CLIENT'],
    ['LTA Reference', 'LRPS-9176019', 'Valid until 2028-06-20 (Locked)'],
    ['Active Facilities', facilities.length, `Isolated tenant_${workspace.info.slug?.replace('-', '_')}`],
    ['Contracted Budget (USD)', kpis.contractedBudgetUsd, 'Total contracted budget'],
    ['Verified Volume (m3)', kpis.verifiedM3, 'Client-verified deliveries'],
    ['Delivered Value (USD)', kpis.deliveredUsd, 'Locked contract pricing'],
    ['Client Invoiced (USD)', kpis.invoicedUsd, `${clientInvoices.length} invoices`],
    ['Confirmed Paid (USD)', kpis.paidUsd, 'Confirmed receipts'],
    ['Outstanding Balance (USD)', kpis.outstandingUsd, 'Client receivables'],
  ];
  if (includeMargins) {
    summaryRows.push(['Subcontractor Fleet Cost (USD)', kpis.subcontractorCostUsd, 'Admin-only']);
    summaryRows.push(['Gross Margin (USD)', kpis.grossMarginUsd, `${kpis.marginPct.toFixed(1)}% (Admin-only)`]);
  }

  const facilityRows: (string | number)[][] = [
    [
      'Facility ID',
      'Facility Name',
      'Hub FO',
      'Destination',
      'Monthly Liters',
      'Months',
      'Asphalt km',
      'Non-Asphalt km',
      'Pumpy km',
      'LTA Rate ($/m3)',
      'Contract Budget (USD)',
    ],
    ...facilities.map((f) => [
      f.id,
      f.name,
      f.hubFo === 'Other' && f.hubFoOther ? f.hubFoOther : f.hubFo,
      f.destination,
      f.monthlyLiters,
      f.durationMonths,
      f.kmAsphalt,
      f.kmNonAsphalt,
      f.kmPumpy,
      getFacilityLtaUnitRate(f),
      calculateFacilityContractBudgetUsd(f),
    ]),
  ];

  const ltaRows: (string | number)[][] = [
    [
      'ID',
      'Hub FO',
      'Destination',
      'Lookup Key',
      'Water ($/m3)',
      'Asphalt ($/km)',
      'Non-Asphalt ($/km)',
      'Pumpy ($/km)',
      'LTA Ref',
      'Valid Until',
      'Locked',
    ],
    ...LTA_RATES_28.map((r) => [
      r.id,
      r.hubFo,
      r.destination,
      r.lookupKey,
      r.waterCostM3,
      r.asphaltKmRate,
      r.nonAsphaltKmRate,
      r.pumpyKmRate,
      r.ltaRef,
      r.validUntil,
      'LOCKED',
    ]),
  ];

  const cal = build365DayCalendar(year);
  const delLookup = new Map<string, number>();
  for (const d of deliveries) {
    const key = `${d.facilityId}|${d.deliveryDate}`;
    delLookup.set(key, (delLookup.get(key) ?? 0) + d.qtyLiters);
  }
  const lastCol = colIndexToLetter(3 + cal.days.length);
  const matrixFormulas = new Set<string>();
  const matrixRows: (string | number)[][] = [
    ['Facility ID', 'Health Facility', 'Total Liters', ...cal.days.map((d) => d.isoDate)],
    ['', 'Month', '', ...cal.days.map((d) => `${d.monthShort} ${year}`)],
    ['', 'ISO Week', '', ...cal.days.map((d) => d.isoWeek)],
    [
      '',
      'Day (Fri-Sat Weekend)',
      '',
      ...cal.days.map((d) => `${d.weekdayShort} ${d.dayOfMonth}${d.isYemenWeekend ? '*' : ''}`),
    ],
    ...facilities.map((f, idx) => {
      const rNum = 5 + idx;
      matrixFormulas.add(`${rNum}:3`);
      return [
        f.id,
        f.name,
        `=SUM(D${rNum}:${lastCol}${rNum})`,
        ...cal.days.map((d) => delLookup.get(`${f.id}|${d.isoDate}`) ?? 0),
      ];
    }),
  ];

  const facNameMap = new Map(facilities.map((f) => [f.id, f.name]));
  const waybillRows: (string | number)[][] = [
    [
      'Delivery Date',
      'Facility ID',
      'Facility Name',
      'Qty Liters',
      'Waybill No',
      'Truck Plate',
      'Driver Name',
      'FRC (mg/L)',
      'Tanker Clean',
      'Verification Status',
      'Remarks',
    ],
    ...deliveries.map((d) => [
      d.deliveryDate,
      d.facilityId,
      facNameMap.get(d.facilityId) ?? '',
      d.qtyLiters,
      d.waybillNo,
      d.truckPlate,
      d.driverName,
      d.frcChlorinePpm ?? d.frcMgL ?? '',
      d.tankerClean ? 'Yes' : 'No',
      d.status,
      d.remarks ?? '',
    ]),
  ];

  const invoiceRows: (string | number)[][] = [
    [
      'Invoice No',
      'Client Name',
      'Period Start',
      'Period End',
      'Total m3',
      'Subtotal (USD)',
      'Tax (USD)',
      'Total (USD)',
      'Paid (USD)',
      'Balance Due (USD)',
      'Status',
    ],
    ...clientInvoices.map((inv) => [
      inv.invoiceNo,
      inv.clientName,
      inv.periodStart,
      inv.periodEnd,
      inv.totalM3,
      inv.subtotalUsd,
      inv.taxUsd,
      inv.totalUsd,
      inv.paidUsd,
      Math.max(0, Math.round((inv.totalUsd - inv.paidUsd) * 100) / 100),
      inv.status,
    ]),
  ];

  const sheets: SheetPayload[] = [
    { title: 'Executive Summary', rows: summaryRows },
    { title: 'Facilities & Budget', rows: facilityRows },
    { title: 'LTA Rates (LRPS-9176019)', rows: ltaRows, protectLocked: true },
    { title: '365-Day Delivery Matrix', rows: matrixRows, formulaCells: matrixFormulas },
    { title: 'Waybill & FRC Log', rows: waybillRows },
    { title: 'Client Invoices', rows: invoiceRows },
  ];

  const slugTag = matchedClient ? matchedClient.clientCode.toLowerCase() : 'all-clients';
  return {
    filename: `client_budget_workbook_${slugTag}_${workspace.info.slug ?? 'tenant'}_${year}.xlsx`,
    bytes: serializeWorkbookToXlsxBytes(sheets),
    sheetNames: sheets.map((s) => s.title),
  };
}

/** Backward-compatible alias for buildClientBudgetWorkbookXlsx. */
export function buildWhoClientWorkbookXlsx(
  workspace: TenantWorkspaceData,
  role: PortalRole,
  year = 2026,
): { filename: string; bytes: Uint8Array; sheetNames: string[] } {
  return buildClientBudgetWorkbookXlsx(workspace, role, { year });
}

export interface SubcontractorExportOptions {
  year?: number;
  subcontractorId?: string;
  vendorCode?: string;
  clientId?: string;
  contractId?: string;
}

export function buildSubcontractorWorkbookXlsx(
  workspace: TenantWorkspaceData,
  role: PortalRole,
  yearOrOptions: number | SubcontractorExportOptions = 2026,
): { filename: string; bytes: Uint8Array; sheetNames: string[] } {
  if (role === 'client_who') {
    throw new Error('HTTP 403 Forbidden: Client role cannot export Subcontractor rate workbooks.');
  }

  const opts: SubcontractorExportOptions =
    typeof yearOrOptions === 'number' ? { year: yearOrOptions } : yearOrOptions;
  const year = opts.year ?? 2026;
  const matchedVendor = workspace.subcontractors.find(
    (s) =>
      (opts.subcontractorId && s.subcontractorId === opts.subcontractorId) ||
      (opts.vendorCode && s.vendorCode.toLowerCase() === opts.vendorCode.toLowerCase()),
  );
  const subId = opts.subcontractorId ?? matchedVendor?.subcontractorId;

  const subRates = workspace.subcontractorRates.filter(
    (r) =>
      (!subId || r.subcontractorId === subId) &&
      (!opts.clientId || r.clientId === opts.clientId) &&
      (!opts.contractId || r.contractId === opts.contractId),
  );
  const allowedFacIds = subId ? new Set(subRates.map((r) => r.facilityId)) : null;
  const facilities = workspace.facilities.filter(
    (f) =>
      (!allowedFacIds || allowedFacIds.has(f.id)) &&
      (!opts.clientId || f.clientId === opts.clientId) &&
      (!opts.contractId || f.contractId === opts.contractId),
  );
  const deliveries = workspace.deliveries.filter(
    (d) =>
      (!subId || !d.subcontractorId || d.subcontractorId === subId) &&
      (!allowedFacIds || allowedFacIds.has(d.facilityId)) &&
      (!opts.clientId || !d.clientId || d.clientId === opts.clientId) &&
      (!opts.contractId || !d.contractId || d.contractId === opts.contractId),
  );
  const subInvoices = workspace.subcontractorInvoices.filter(
    (inv) =>
      (!subId || inv.subcontractorId === subId) &&
      (!opts.clientId || inv.clientId === opts.clientId) &&
      (!opts.contractId || inv.contractId === opts.contractId),
  );

  const facById = new Map(facilities.map((f) => [f.id, f]));
  const rateRows: (string | number)[][] = [
    [
      'Subcontractor',
      'Facility ID',
      'Facility Name',
      'Hub FO',
      'Destination',
      'Asphalt km',
      'Non-Asphalt km',
      'Pumpy km',
      'Water ($/m3)',
      'Asphalt ($/km)',
      'Non-Asphalt ($/km)',
      'Pumpy ($/km)',
      'Agreed Fleet Rate ($/m3)',
    ],
    ...subRates.map((sr) => {
      const fac = facById.get(sr.facilityId);
      return [
        sr.vendorName ?? sr.subcontractorName,
        sr.facilityId,
        fac?.name ?? '',
        fac?.hubFo ?? '',
        fac?.destination ?? '',
        fac?.kmAsphalt ?? 0,
        fac?.kmNonAsphalt ?? 0,
        fac?.kmPumpy ?? 0,
        sr.waterCostM3,
        sr.asphaltKmRate,
        sr.nonAsphaltKmRate,
        sr.pumpyKmRate,
        fac ? getFacilitySubUnitRate(fac, subRates, sr.subcontractorId) : (sr.costRateUsd ?? 0),
      ];
    }),
  ];

  const cal = build365DayCalendar(year);
  const delLookup = new Map<string, number>();
  for (const d of deliveries) {
    const key = `${d.facilityId}|${d.deliveryDate}`;
    delLookup.set(key, (delLookup.get(key) ?? 0) + d.qtyLiters);
  }
  const lastCol = colIndexToLetter(3 + cal.days.length);
  const matrixFormulas = new Set<string>();
  const matrixRows: (string | number)[][] = [
    ['Facility ID', 'Health Facility', 'Total Liters', ...cal.days.map((d) => d.isoDate)],
    ['', 'Month', '', ...cal.days.map((d) => `${d.monthShort} ${year}`)],
    ['', 'ISO Week', '', ...cal.days.map((d) => d.isoWeek)],
    ['', 'Day (Fri-Sat Weekend)', '', ...cal.days.map((d) => `${d.weekdayShort} ${d.dayOfMonth}`)],
    ...facilities.map((f, idx) => {
      const rNum = 5 + idx;
      matrixFormulas.add(`${rNum}:3`);
      return [
        f.id,
        f.name,
        `=SUM(D${rNum}:${lastCol}${rNum})`,
        ...cal.days.map((d) => delLookup.get(`${f.id}|${d.isoDate}`) ?? 0),
      ];
    }),
  ];

  const waybillRows: (string | number)[][] = [
    [
      'Delivery Date',
      'Facility ID',
      'Facility Name',
      'Qty Liters',
      'Waybill No',
      'Truck Plate',
      'Driver Name',
      'FRC (mg/L)',
      'Tanker Clean',
      'Verification Status',
      'Remarks',
    ],
    ...deliveries.map((d) => [
      d.deliveryDate,
      d.facilityId,
      facById.get(d.facilityId)?.name ?? '',
      d.qtyLiters,
      d.waybillNo,
      d.truckPlate,
      d.driverName,
      d.frcChlorinePpm ?? d.frcMgL ?? '',
      d.tankerClean ? 'Yes' : 'No',
      d.status,
      d.remarks ?? '',
    ]),
  ];

  const subInvRows: (string | number)[][] = [
    [
      'Invoice No',
      'Period Start',
      'Period End',
      'Total m3',
      'Total Payable (USD)',
      'Paid (USD)',
      'Balance (USD)',
      'Status',
      'Waybill Bundle',
    ],
    ...subInvoices.map((inv) => [
      inv.invoiceNo,
      inv.periodStart,
      inv.periodEnd,
      inv.totalM3,
      inv.netPayableUsd ?? inv.totalUsd,
      inv.paidUsd,
      Math.max(0, Math.round(((inv.netPayableUsd ?? inv.totalUsd) - inv.paidUsd) * 100) / 100),
      inv.status,
      inv.waybillBundleRef ?? '',
    ]),
  ];

  const sheets: SheetPayload[] = [
    { title: 'Subcontractor Rate Card', rows: rateRows },
    { title: '365-Day Delivery Matrix', rows: matrixRows, formulaCells: matrixFormulas },
    { title: 'Waybill & FRC Compliance', rows: waybillRows },
    { title: 'Subcontractor Invoices', rows: subInvRows },
  ];

  const vendorTag = matchedVendor ? matchedVendor.vendorCode.toLowerCase() : 'all-vendors';
  return {
    filename: `subcontractor_workbook_${vendorTag}_${workspace.info.slug ?? 'tenant'}_${year}.xlsx`,
    bytes: serializeWorkbookToXlsxBytes(sheets),
    sheetNames: sheets.map((s) => s.title),
  };
}

// ---------------------------------------------------------------------------
// Validated .xlsx Parser (Supports STORE & DEFLATE archives in Browser & Node)
// ---------------------------------------------------------------------------

async function inflateRawBytes(compressed: Uint8Array): Promise<Uint8Array> {
  const ds = new DecompressionStream('deflate-raw');
  const writer = ds.writable.getWriter();
  writer.write(compressed as unknown as BufferSource);
  writer.close();
  const reader = ds.readable.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      chunks.push(value);
      total += value.length;
      if (total > 50 * 1024 * 1024) {
        throw new Error('Excel archive exceeds maximum safe uncompressed size.');
      }
    }
  }
  const out = new Uint8Array(total);
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.length;
  }
  return out;
}

export async function readZipEntries(bytes: Uint8Array): Promise<Map<string, Uint8Array>> {
  if (bytes.length < 22 || bytes[0] !== 0x50 || bytes[1] !== 0x4b || bytes[2] !== 0x03 || bytes[3] !== 0x04) {
    throw new Error('Invalid .xlsx archive signature.');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  // Locate End of Central Directory (EOCD)
  let eocdOffset = -1;
  const minOffset = Math.max(0, bytes.length - 65557);
  for (let i = bytes.length - 22; i >= minOffset; i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error('Corrupted .xlsx ZIP directory.');
  }

  const totalEntries = view.getUint16(eocdOffset + 10, true);
  if (totalEntries > 200) {
    throw new Error('Excel archive exceeds safe entry limit.');
  }
  const centralOffset = view.getUint32(eocdOffset + 16, true);
  const files = new Map<string, Uint8Array>();

  let pos = centralOffset;
  for (let i = 0; i < totalEntries; i++) {
    if (view.getUint32(pos, true) !== 0x02014b50) {
      throw new Error('Malformed ZIP central directory entry.');
    }
    const method = view.getUint16(pos + 10, true);
    const compSize = view.getUint32(pos + 20, true);
    const nameLen = view.getUint16(pos + 28, true);
    const extraLen = view.getUint16(pos + 30, true);
    const commentLen = view.getUint16(pos + 32, true);
    const localHeaderOffset = view.getUint32(pos + 42, true);
    const name = textDecoder.decode(bytes.subarray(pos + 46, pos + 46 + nameLen));
    pos += 46 + nameLen + extraLen + commentLen;

    const lower = name.toLowerCase();
    if (lower.includes('..') || lower.startsWith('/')) {
      throw new Error('Unsafe archive entry path rejected.');
    }
    if (lower.includes('vbaproject.bin') || lower.endsWith('.bin')) {
      throw new Error('Macro-enabled Excel binaries are strictly forbidden.');
    }

    const localNameLen = view.getUint16(localHeaderOffset + 26, true);
    const localExtraLen = view.getUint16(localHeaderOffset + 28, true);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const rawSlice = bytes.subarray(dataStart, dataStart + compSize);

    let data: Uint8Array;
    if (method === 0) {
      data = rawSlice;
    } else if (method === 8) {
      data = await inflateRawBytes(rawSlice);
    } else {
      throw new Error(`Unsupported ZIP compression method (${method}).`);
    }

    if (lower.endsWith('.xml') || lower.endsWith('.rels')) {
      const asStr = textDecoder.decode(data);
      if (asStr.includes('<!DOCTYPE') || asStr.includes('<!ENTITY')) {
        throw new Error('Unsafe XML declarations (DTD/ENTITY) rejected.');
      }
    }
    files.set(name, data);
  }

  return files;
}

export function parseWorksheetXmlRows(xmlText: string, sharedStrings: string[]): string[][] {
  const rows: string[][] = [];
  const rowRegex = /<row\b[^>]*r="(\d+)"[^>]*>([\s\S]*?)<\/row>/g;
  const cellRegex = /<c\b([^>]*)>([\s\S]*?)<\/c>/g;

  let rowMatch: RegExpExecArray | null;
  while ((rowMatch = rowRegex.exec(xmlText)) !== null) {
    const rowIdx = Number(rowMatch[1]) - 1;
    while (rows.length <= rowIdx) rows.push([]);
    const rowBody = rowMatch[2];
    const rowArr = rows[rowIdx];

    let cellMatch: RegExpExecArray | null;
    while ((cellMatch = cellRegex.exec(rowBody)) !== null) {
      const attrs = cellMatch[1];
      const inner = cellMatch[2];
      const refMatch = /r="([A-Z]+)\d+"/.exec(attrs);
      const colIdx = refMatch ? colLetterToIndex(refMatch[1]) - 1 : rowArr.length;
      while (rowArr.length <= colIdx) rowArr.push('');

      const typeMatch = /t="([^"]+)"/.exec(attrs);
      const cellType = typeMatch ? typeMatch[1] : '';
      let val = '';
      if (cellType === 'inlineStr') {
        const tMatch = /<t[^>]*>([\s\S]*?)<\/t>/.exec(inner);
        val = tMatch ? xmlUnescape(tMatch[1]) : '';
      } else if (cellType === 's') {
        const vMatch = /<v>([\s\S]*?)<\/v>/.exec(inner);
        const idx = vMatch ? Number(vMatch[1]) : -1;
        val = idx >= 0 && idx < sharedStrings.length ? sharedStrings[idx] : '';
      } else {
        const vMatch = /<v>([\s\S]*?)<\/v>/.exec(inner);
        val = vMatch ? xmlUnescape(vMatch[1]) : '';
      }
      rowArr[colIdx] = val;
    }
  }
  return rows;
}

export const UNSUPPORTED_WORKBOOK_SHEETS_CODE = 'UNSUPPORTED_WORKBOOK_SHEETS';

export const RECOGNIZED_WAYBILL_SHEETS = [
  'Waybill & FRC Log',
  'Waybill & FRC Compliance',
  'Waybill & Trip Log',
] as const;

export const RECOGNIZED_MATRIX_SHEETS = [
  '365-Day Delivery Matrix',
  'Daily Delivery Log',
] as const;

export const RECOGNIZED_NATIVE_WORKBOOK_SHEETS = [
  'Budget Breakdown',
  'Subcontractor Rate Card',
  'Daily Delivery Log',
  'Waybill & Trip Log',
  'Executive Dashboard',
  'Periodic Reports',
  'Year Calendar',
  'UNICEF LTA Rates (Ref)',
  'Reference LTA Rates',
  'Waybill & FRC Log',
  'Waybill & FRC Compliance',
  '365-Day Delivery Matrix',
] as const;

function findSheetCaseInsensitive(
  sheets: Map<string, string[][]>,
  candidates: readonly string[],
): string | null {
  const byLower = new Map<string, string>();
  for (const name of sheets.keys()) {
    byLower.set(name.trim().toLowerCase(), name);
  }
  for (const cand of candidates) {
    const matched = byLower.get(cand.trim().toLowerCase());
    if (matched) return matched;
  }
  return null;
}

function detectHeaderRowIndex(rows: string[][], maxScanRows = 8): { rowIdx: number; mapping: Record<string, number> } {
  let bestIdx = 0;
  let bestMapping: Record<string, number> = rows.length > 0 ? mapWorkbookHeaders(rows[0]) : {};
  let bestScore = Object.keys(bestMapping).length;
  const limit = Math.min(rows.length, maxScanRows);
  for (let i = 1; i < limit; i++) {
    const m = mapWorkbookHeaders(rows[i]);
    const score = Object.keys(m).length;
    if (score > bestScore) {
      bestIdx = i;
      bestMapping = m;
      bestScore = score;
    }
  }
  return { rowIdx: bestIdx, mapping: bestMapping };
}

function extractBudgetBreakdownRows(sheets: Map<string, string[][]>): ParsedBudgetLineRow[] {
  const sheetName = findSheetCaseInsensitive(sheets, ['Budget Breakdown']);
  if (!sheetName) return [];
  const rows = sheets.get(sheetName) ?? [];
  const extracted: ParsedBudgetLineRow[] = [];

  // Detect whether this is a flat exported table (row 0 has 'facility_name') or native v9 template (rows 5-6 headers, data from row 7 = idx 6)
  const firstRowNorm = (rows[0] ?? []).map((c) => normalizeHeaderKey(c));
  const isFlatExport = firstRowNorm.includes('facility_name') && firstRowNorm.includes('monthly_liters');

  if (isFlatExport) {
    const idxName = firstRowNorm.indexOf('facility_name');
    const idxHub = firstRowNorm.indexOf('hub_fo');
    const idxDest = firstRowNorm.indexOf('destination');
    const idxHubDest = firstRowNorm.indexOf('hub_destination');
    const idxLiters = firstRowNorm.indexOf('monthly_liters');
    const idxDur = firstRowNorm.indexOf('duration_months');
    const idxKmA = firstRowNorm.indexOf('km_asphalt');
    const idxKmNA = firstRowNorm.indexOf('km_non_asphalt');
    const idxKmP = firstRowNorm.indexOf('km_pumpy');
    for (let r = 1; r < rows.length; r++) {
      const row = rows[r] ?? [];
      const facilityName = (row[idxName] ?? '').trim();
      if (!facilityName || /^total/i.test(facilityName)) continue;
      const monthlyLiters = Math.round(Number(row[idxLiters] ?? 0));
      if (!Number.isFinite(monthlyLiters) || monthlyLiters <= 0) continue;
      const hubDest =
        idxHubDest >= 0 && row[idxHubDest]?.trim()
          ? row[idxHubDest].trim()
          : `${(row[idxHub] ?? 'Aden FO').trim()} | ${(row[idxDest] ?? 'Aden').trim()}`;
      extracted.push({
        row: r + 1,
        facilityName,
        hubDestination: hubDest,
        monthlyLiters,
        durationMonths: Math.max(1, Math.round(Number(row[idxDur] ?? 1) || 1)),
        kmAsphalt: Math.max(0, Number(idxKmA >= 0 ? row[idxKmA] : 0) || 0),
        kmNonAsphalt: Math.max(0, Number(idxKmNA >= 0 ? row[idxKmNA] : 0) || 0),
        kmPumpy: Math.max(0, Number(idxKmP >= 0 ? row[idxKmP] : 0) || 0),
      });
    }
    return extracted;
  }

  // Native WHO v9_2 multi-row template: Col B (1)=Facility, C (2)=Hub | Dest, D (3)=Liters/Mo, F (5)=Duration, I (8)=KM Asph, L (11)=KM NonAsph, O (14)=KM Pumpy
  let startRow = 6;
  for (let r = 0; r < Math.min(rows.length, 10); r++) {
    const joined = (rows[r] ?? []).join(' ').toLowerCase();
    if (joined.includes('liter / mo') || joined.includes('km asphalt')) {
      startRow = r + 1;
      break;
    }
  }
  for (let r = startRow; r < rows.length; r++) {
    const row = rows[r] ?? [];
    const facilityName = (row[1] ?? '').trim();
    if (!facilityName || /^total/i.test(facilityName) || /^grand total/i.test(facilityName)) continue;
    const hubDestination = (row[2] ?? '').trim();
    const monthlyLiters = Math.round(Number(row[3] ?? 0));
    if (!Number.isFinite(monthlyLiters) || monthlyLiters <= 0) continue;
    extracted.push({
      row: r + 1,
      facilityName,
      hubDestination: hubDestination || 'Aden FO | Aden',
      monthlyLiters,
      durationMonths: Math.max(1, Math.round(Number(row[5] ?? 1) || 1)),
      kmAsphalt: Math.max(0, Number(row[8] ?? 0) || 0),
      kmNonAsphalt: Math.max(0, Number(row[11] ?? 0) || 0),
      kmPumpy: Math.max(0, Number(row[14] ?? 0) || 0),
    });
  }
  return extracted;
}

function extractSubRateCardRows(sheets: Map<string, string[][]>): ParsedSubRateLineRow[] {
  const sheetName = findSheetCaseInsensitive(sheets, ['Subcontractor Rate Card']);
  if (!sheetName) return [];
  const rows = sheets.get(sheetName) ?? [];
  const extracted: ParsedSubRateLineRow[] = [];

  const firstRowNorm = (rows[0] ?? []).map((c) => normalizeHeaderKey(c));
  const isFlatExport =
    firstRowNorm.includes('assigned_monthly_liters') || firstRowNorm.includes('water_cost_m3');
  if (isFlatExport) {
    const idxName =
      firstRowNorm.indexOf('facility_name') >= 0
        ? firstRowNorm.indexOf('facility_name')
        : firstRowNorm.indexOf('site_code');
    const idxGov =
      firstRowNorm.indexOf('governorate_area') >= 0
        ? firstRowNorm.indexOf('governorate_area')
        : firstRowNorm.indexOf('destination');
    const idxLiters = firstRowNorm.indexOf('assigned_monthly_liters');
    const idxDur = firstRowNorm.indexOf('duration_months');
    const idxWater = firstRowNorm.indexOf('water_cost_m3');
    const idxAsph = firstRowNorm.indexOf('asphalt_km_rate');
    const idxNonAsph = firstRowNorm.indexOf('non_asphalt_km_rate');
    const idxPumpy = firstRowNorm.indexOf('pumpy_km_rate');
    const idxKmA = firstRowNorm.indexOf('km_asphalt');
    const idxKmNA = firstRowNorm.indexOf('km_non_asphalt');
    const idxKmP = firstRowNorm.indexOf('km_pumpy');
    for (let r = 1; r < rows.length; r++) {
      const row = rows[r] ?? [];
      const facilityName = (idxName >= 0 ? row[idxName] : '').trim();
      if (!facilityName || /^total/i.test(facilityName)) continue;
      extracted.push({
        row: r + 1,
        facilityName,
        governorateArea: (idxGov >= 0 ? row[idxGov] : '').trim(),
        assignedMonthlyLiters: Math.max(1000, Math.round(Number(idxLiters >= 0 ? row[idxLiters] : 100000) || 100000)),
        durationMonths: Math.max(1, Math.round(Number(idxDur >= 0 ? row[idxDur] : 12) || 12)),
        waterRateUsdM3: Math.max(0, Number(idxWater >= 0 ? row[idxWater] : 0) || 0),
        asphaltRateUsdKm: Math.max(0, Number(idxAsph >= 0 ? row[idxAsph] : 0) || 0),
        nonAsphaltRateUsdKm: Math.max(0, Number(idxNonAsph >= 0 ? row[idxNonAsph] : 0) || 0),
        pumpyRateUsdKm: Math.max(0, Number(idxPumpy >= 0 ? row[idxPumpy] : 0) || 0),
        kmAsphalt: Math.max(0, Number(idxKmA >= 0 ? row[idxKmA] : 0) || 0),
        kmNonAsphalt: Math.max(0, Number(idxKmNA >= 0 ? row[idxKmNA] : 0) || 0),
        kmPumpy: Math.max(0, Number(idxKmP >= 0 ? row[idxKmP] : 0) || 0),
      });
    }
    return extracted;
  }

  // Native WAC Subcontractor v1 template: Col B(1)=Facility, C(2)=Gov/Area, D(3)=Liters/Mo, G(6)=Duration, H(7)=Water, I(8)=Asph, J(9)=NonAsph, K(10)=Pumpy, L(11)=KM Asph, M(12)=KM Non/Pumpy
  let startRow = 6;
  for (let r = 0; r < Math.min(rows.length, 10); r++) {
    const joined = (rows[r] ?? []).join(' ').toLowerCase();
    if (joined.includes('liters / mo') || joined.includes('water cost')) {
      startRow = r + 1;
      break;
    }
  }
  for (let r = startRow; r < rows.length; r++) {
    const row = rows[r] ?? [];
    const facilityName = (row[1] ?? '').trim();
    if (!facilityName || /^total/i.test(facilityName)) continue;
    const assignedMonthlyLiters = Math.round(Number(row[3] ?? 0));
    if (!Number.isFinite(assignedMonthlyLiters) || assignedMonthlyLiters <= 0) continue;
    extracted.push({
      row: r + 1,
      facilityName,
      governorateArea: (row[2] ?? '').trim(),
      assignedMonthlyLiters,
      durationMonths: Math.max(1, Math.round(Number(row[6] ?? 1) || 1)),
      waterRateUsdM3: Math.max(0, Number(row[7] ?? 0) || 0),
      asphaltRateUsdKm: Math.max(0, Number(row[8] ?? 0) || 0),
      nonAsphaltRateUsdKm: Math.max(0, Number(row[9] ?? 0) || 0),
      pumpyRateUsdKm: Math.max(0, Number(row[10] ?? 0) || 0),
      kmAsphalt: Math.max(0, Number(row[11] ?? 0) || 0),
      kmNonAsphalt: Math.max(0, Number(row[12] ?? 0) || 0),
      kmPumpy: 0,
    });
  }
  return extracted;
}

export async function parseDeliveriesFromXlsxBytes(params: {
  bytes: Uint8Array;
  filename: string;
  workspace: TenantWorkspaceData;
  clientId?: string;
  contractId?: string;
  subcontractorId?: string;
  vendorCode?: string;
  quarantineInvalidRows?: boolean;
}): Promise<{
  sourceSheet: string;
  sheetNames: string[];
  deliveries: Omit<DailyDelivery, 'id'>[];
  accepted: Omit<DailyDelivery, 'id'>[];
  quarantined: WorkbookValidationRowError[];
  headerMapping: Record<string, number>;
  budgetLines: ParsedBudgetLineRow[];
  subRateLines: ParsedSubRateLineRow[];
}> {
  if (!params.filename.toLowerCase().endsWith('.xlsx')) {
    throw new Error('Only .xlsx Excel workbooks are permitted (macros/.xlsm rejected).');
  }
  if (params.bytes.length === 0) {
    throw new Error('Uploaded Excel file is empty.');
  }
  if (params.bytes.length > MAX_XLSX_BYTES) {
    throw new Error('Excel file exceeds the 10 MB upload limit.');
  }

  const files = await readZipEntries(params.bytes);
  const wbBytes = files.get('xl/workbook.xml');
  const relsBytes = files.get('xl/_rels/workbook.xml.rels');
  if (!wbBytes || !relsBytes) {
    throw new Error('Malformed .xlsx archive: missing xl/workbook.xml.');
  }

  // Parse sharedStrings if present
  const sharedStrings: string[] = [];
  const ssBytes = files.get('xl/sharedStrings.xml');
  if (ssBytes) {
    const ssXml = textDecoder.decode(ssBytes);
    const siRegex = /<si>([\s\S]*?)<\/si>/g;
    let siMatch: RegExpExecArray | null;
    while ((siMatch = siRegex.exec(ssXml)) !== null) {
      const tParts: string[] = [];
      const tRegex = /<t[^>]*>([\s\S]*?)<\/t>/g;
      let tm: RegExpExecArray | null;
      while ((tm = tRegex.exec(siMatch[1])) !== null) {
        tParts.push(xmlUnescape(tm[1]));
      }
      sharedStrings.push(tParts.join(''));
    }
  }

  // Map rId -> target path (attribute-order independent; handles '/xl/...' and 'worksheets/...' targets)
  const relsMap = new Map<string, string>();
  const relsXml = textDecoder.decode(relsBytes);
  const relTagRegex = /<Relationship\b([^>]+)\/?>/g;
  let relMatch: RegExpExecArray | null;
  while ((relMatch = relTagRegex.exec(relsXml)) !== null) {
    const attrs = relMatch[1];
    const idMatch = /\bId="([^"]+)"/.exec(attrs);
    const targetMatch = /\bTarget="([^"]+)"/.exec(attrs);
    if (!idMatch || !targetMatch) continue;
    const rawTarget = targetMatch[1].replace(/^\/+/, '');
    const target = rawTarget.startsWith('xl/') ? rawTarget : `xl/${rawTarget}`;
    relsMap.set(idMatch[1], target);
  }

  // Map sheet name -> rows (attribute-order independent)
  const sheets = new Map<string, string[][]>();
  const wbXml = textDecoder.decode(wbBytes);
  const sheetTagRegex = /<sheet\b([^>]+)\/?>/g;
  let sMatch: RegExpExecArray | null;
  while ((sMatch = sheetTagRegex.exec(wbXml)) !== null) {
    const attrs = sMatch[1];
    const nameMatch = /\bname="([^"]+)"/.exec(attrs);
    const ridMatch = /\br:id="([^"]+)"/.exec(attrs);
    if (!nameMatch || !ridMatch) continue;
    const name = xmlUnescape(nameMatch[1]);
    const targetPath = relsMap.get(ridMatch[1]);
    if (!targetPath) continue;
    const wsBytes = files.get(targetPath);
    if (!wsBytes) continue;
    sheets.set(name, parseWorksheetXmlRows(textDecoder.decode(wsBytes), sharedStrings));
  }

  const facIdToName = new Map(
    params.workspace.facilities.map((f) => [f.id, f.name.trim().toLowerCase()]),
  );
  const facNameMap = new Map(
    params.workspace.facilities.map((f) => [f.name.trim().toLowerCase(), f.id]),
  );
  const facCodeMap = new Map(
    params.workspace.facilities
      .filter((f) => Boolean(f.facilityCode))
      .map((f) => [f.facilityCode!.trim().toLowerCase(), f.id]),
  );
  const facMeta = new Map(params.workspace.facilities.map((f) => [f.id, f]));

  const resolveFacility = (rawId: string, rawName: string, rawCode?: string): number | null => {
    const cleanName = rawName.trim().toLowerCase();
    const n = Number(rawId);
    if (rawId.trim() !== '' && Number.isInteger(n) && facIdToName.has(n)) {
      if (cleanName && facIdToName.get(n) !== cleanName) {
        return null;
      }
      return n;
    }
    if (cleanName && facNameMap.has(cleanName)) return facNameMap.get(cleanName)!;
    if (rawCode) {
      const codeNorm = rawCode.trim().toLowerCase();
      if (facCodeMap.has(codeNorm)) return facCodeMap.get(codeNorm)!;
      const siteMatch = /^site-(\d+)$/i.exec(codeNorm);
      if (siteMatch && facIdToName.has(Number(siteMatch[1]))) {
        return Number(siteMatch[1]);
      }
    }
    return null;
  };

  const cleanText = (v: string): string => {
    const t = v.trim();
    if (t.startsWith("'") && t.length > 1 && FORMULA_PREFIXES.has(t[1])) {
      return t.slice(1);
    }
    return t;
  };

  const sheetNames = Array.from(sheets.keys());
  const budgetLines = extractBudgetBreakdownRows(sheets);
  const subRateLines = extractSubRateCardRows(sheets);
  const waybillSheetName = findSheetCaseInsensitive(sheets, RECOGNIZED_WAYBILL_SHEETS);

  const deliveries: Omit<DailyDelivery, 'id'>[] = [];
  const quarantined: WorkbookValidationRowError[] = [];
  let headerMapping: Record<string, number> = {};

  if (waybillSheetName) {
    const rows = sheets.get(waybillSheetName) ?? [];
    const detected = detectHeaderRowIndex(rows);
    headerMapping = detected.mapping;
    const dataStartRow = detected.rowIdx + 1;

    const getCell = (row: string[], key: string, fallbackIdx?: number): string => {
      const idx = headerMapping[key] ?? fallbackIdx;
      if (idx === undefined || idx >= row.length) return '';
      return row[idx] ?? '';
    };

    for (let i = dataStartRow; i < rows.length; i++) {
      const row = rows[i];
      if (!row || row.every((c) => !c || !c.trim())) continue;
      // Skip blank template numbered rows (e.g. only '#' column filled in Waybill & Trip Log)
      const nonIndexHasData = row.some((c, idx) => idx > 0 && Boolean(c && c.trim()));
      if (!nonIndexHasData) continue;

      const rawDate = getCell(row, 'delivery_date', 0);
      const isoDate = normalizeExcelDate(rawDate);
      if (!isoDate) {
        quarantined.push({
          row: i + 1,
          reason: `Invalid delivery date '${rawDate}'.`,
          errorCode: 'INVALID_DATE',
        });
        continue;
      }

      const hasHeaders = Object.keys(headerMapping).length > 0;
      const rawId = getCell(row, 'facility_id', hasHeaders ? undefined : 1);
      const rawName = getCell(row, 'facility_name', hasHeaders ? undefined : 2);
      const rawCode = getCell(row, 'facility_code');
      const facilityId = resolveFacility(rawId, rawName, rawCode);
      if (facilityId === null) {
        quarantined.push({
          row: i + 1,
          reason: `facility '${rawName || rawCode || rawId}' not found in this tenant workspace.`,
          errorCode: 'FACILITY_NOT_FOUND',
        });
        continue;
      }

      const rawQtyLiters = getCell(row, 'qty_liters', 3).trim();
      const rawDeliveredM3 = getCell(row, 'delivered_m3').trim();
      let qtyLiters = Number.NaN;
      if (rawQtyLiters !== '') {
        qtyLiters = Math.round(Number(rawQtyLiters));
      } else if (rawDeliveredM3 !== '') {
        qtyLiters = Math.round(Number(rawDeliveredM3) * 1000);
      }
      if (!Number.isFinite(qtyLiters) || qtyLiters < 0) {
        quarantined.push({
          row: i + 1,
          reason: `Invalid Qty Liters '${rawQtyLiters || rawDeliveredM3}'.`,
          errorCode: 'INVALID_QUANTITY',
        });
        continue;
      }

      const rawFrc = getCell(row, 'frc_chlorine_ppm', 7).trim();
      const frcMgL = rawFrc !== '' ? Number(rawFrc) : null;
      if (frcMgL !== null && (!Number.isFinite(frcMgL) || frcMgL < 0 || frcMgL > 5)) {
        quarantined.push({
          row: i + 1,
          reason: `FRC chlorine must be between 0.0 and 5.0 ppm (got '${rawFrc}').`,
          errorCode: 'FRC_OUT_OF_RANGE',
        });
        continue;
      }

      const cleanStr = (getCell(row, 'tanker_clean', 8) || 'Yes').trim().toLowerCase();
      const rawStatus = (getCell(row, 'status', 9) || 'Pending').trim();
      const status =
        rawStatus === 'Verified' || rawStatus === 'Signed'
          ? 'Verified'
          : rawStatus === 'Rejected'
            ? 'Rejected'
            : 'Pending';
      const rawPod = getCell(row, 'pod_signed').trim().toLowerCase();
      const podSigned = rawPod
        ? ['yes', 'true', '1', 'signed'].includes(rawPod)
        : rawStatus === 'Signed'
          ? true
          : undefined;
      const rawTrips = getCell(row, 'trip_count').trim();
      const tripCount = rawTrips !== '' && Number.isFinite(Number(rawTrips)) ? Math.max(0, Math.round(Number(rawTrips))) : 1;
      const rawPlanned = getCell(row, 'planned_m3').trim();
      const plannedM3 = rawPlanned !== '' && Number.isFinite(Number(rawPlanned)) ? Math.max(0, Number(rawPlanned)) : undefined;
      const fac = facMeta.get(facilityId);

      deliveries.push({
        clientId: params.clientId ?? fac?.clientId,
        contractId: params.contractId ?? fac?.contractId,
        facilityId,
        subcontractorId: params.subcontractorId,
        vendorCode: params.vendorCode ?? (cleanText(getCell(row, 'vendor_code')) || undefined),
        vendorName: cleanText(getCell(row, 'vendor_name')) || undefined,
        deliveryDate: isoDate,
        plannedM3,
        deliveredM3: Math.round((qtyLiters / 1000) * 1000) / 1000,
        qtyLiters,
        tripCount,
        waybillNo: cleanText(getCell(row, 'waybill_no', 4)) || `XLSX-${isoDate.replace(/-/g, '')}-${facilityId}`,
        truckPlate: cleanText(getCell(row, 'truck_plate', 5)) || 'IMPORTED',
        driverName: cleanText(getCell(row, 'driver_name', 6)) || 'Imported Log',
        frcChlorinePpm: frcMgL,
        frcMgL,
        tankerClean: !['no', 'false', '0', 'flagged'].includes(cleanStr),
        podSigned,
        status,
        remarks: cleanText(getCell(row, 'remarks', 10)) || undefined,
      });
    }

    if (!params.quarantineInvalidRows && deliveries.length === 0 && quarantined.length > 0) {
      throw new Error(`Row ${quarantined[0].row}: ${quarantined[0].reason}`);
    }

    return {
      sourceSheet: waybillSheetName,
      sheetNames,
      deliveries,
      accepted: deliveries,
      quarantined,
      headerMapping,
      budgetLines,
      subRateLines,
    };
  }

  const matrixSheetName = findSheetCaseInsensitive(sheets, RECOGNIZED_MATRIX_SHEETS);
  if (matrixSheetName) {
    const rows = sheets.get(matrixSheetName) ?? [];
    const isLegacyMatrix = matrixSheetName.trim().toLowerCase() === '365-day delivery matrix';
    if (isLegacyMatrix && rows.length < 5) {
      throw new Error('365-Day Delivery Matrix sheet contains no facility rows.');
    }

    // Scan top rows for explicit ISO / modern serial date columns (years 2000-2099 only so liter values like 20000 never match)
    const asHeaderDate = (cell: string): string | null => {
      const trimmed = (cell ?? '').trim();
      if (/^\d+(\.\d+)?$/.test(trimmed)) {
        const num = Number(trimmed);
        if (num < 36526 || num > 73050) return null;
      }
      return normalizeExcelDate(trimmed);
    };
    const dateCols: { colIdx: number; isoDate: string }[] = [];
    let dateHeaderRowIdx = 0;
    const scanMax = Math.min(rows.length, 8);
    for (let r = 0; r < scanMax; r++) {
      const candidateCols: { colIdx: number; isoDate: string }[] = [];
      for (let c = 0; c < rows[r].length; c++) {
        const ds = asHeaderDate(rows[r][c]);
        if (ds) {
          candidateCols.push({ colIdx: c, isoDate: ds });
        }
      }
      if (candidateCols.length > dateCols.length) {
        dateCols.length = 0;
        dateCols.push(...candidateCols);
        dateHeaderRowIdx = r;
      }
    }

    // Fallback for native v9_2 / v1 Excel templates where Day 1..365 columns (I..NI = col 8+) use formula dates
    let dataStartRow = isLegacyMatrix ? 4 : dateHeaderRowIdx + 1;
    if (dateCols.length === 0) {
      let templateYear = 2026;
      for (let r = 0; r < scanMax; r++) {
        const row = rows[r] ?? [];
        for (let c = 0; c < Math.min(row.length, 4); c++) {
          if (String(row[c] ?? '').trim().toUpperCase().startsWith('YEAR') && row[c + 1]) {
            const parsedYr = Number(row[c + 1]);
            if (parsedYr >= 2020 && parsedYr <= 2100) templateYear = parsedYr;
          }
        }
      }
      const cal = build365DayCalendar(templateYear);
      cal.days.forEach((d, idx) => {
        dateCols.push({ colIdx: 8 + idx, isoDate: d.isoDate });
      });
      dataStartRow = Math.min(rows.length, 7);
    }

    for (let r = dataStartRow; r < rows.length; r++) {
      const row = rows[r];
      if (!row || row.every((c) => !c || !c.trim())) continue;
      // Skip non-facility summary or blank template rows (e.g. 'TOTAL' or empty name)
      const col0 = (row[0] ?? '').trim();
      const col1 = (row[1] ?? '').trim();
      if (!col1 && !/^\d+$/.test(col0)) continue;
      if (/^total/i.test(col0) || /^total/i.test(col1)) continue;

      let rowHasPositiveQty = false;
      for (const { colIdx } of dateCols) {
        if (colIdx < row.length && Number(row[colIdx] ?? '0') > 0) {
          rowHasPositiveQty = true;
          break;
        }
      }

      const facilityId = resolveFacility(col0, col1);
      if (facilityId === null) {
        if (rowHasPositiveQty || isLegacyMatrix) {
          quarantined.push({
            row: r + 1,
            reason: `facility '${col1 || col0}' not found in this tenant workspace.`,
            errorCode: 'FACILITY_NOT_FOUND',
          });
        }
        continue;
      }
      const fac = facMeta.get(facilityId);
      for (const { colIdx, isoDate } of dateCols) {
        if (colIdx >= row.length) continue;
        const qty = Math.round(Number(row[colIdx] ?? '0'));
        if (qty > 0) {
          deliveries.push({
            clientId: params.clientId ?? fac?.clientId,
            contractId: params.contractId ?? fac?.contractId,
            facilityId,
            subcontractorId: params.subcontractorId,
            vendorCode: params.vendorCode,
            deliveryDate: isoDate,
            deliveredM3: Math.round((qty / 1000) * 1000) / 1000,
            qtyLiters: qty,
            tripCount: 1,
            waybillNo: `XLSX-${isoDate.replace(/-/g, '')}-${facilityId}`,
            truckPlate: 'IMPORTED',
            driverName: 'Matrix Import',
            frcChlorinePpm: 0.45,
            frcMgL: 0.45,
            tankerClean: true,
            status: 'Pending',
          });
        }
      }
    }
    return {
      sourceSheet: matrixSheetName,
      sheetNames,
      deliveries,
      accepted: deliveries,
      quarantined,
      headerMapping,
      budgetLines,
      subRateLines,
    };
  }

  // Accept recognized native v9_2 / v1 workbook sheets without false rejection
  const recognizedNativeSheet = findSheetCaseInsensitive(sheets, RECOGNIZED_NATIVE_WORKBOOK_SHEETS);
  if (recognizedNativeSheet) {
    const rows = sheets.get(recognizedNativeSheet) ?? [];
    const detected = detectHeaderRowIndex(rows);
    return {
      sourceSheet: recognizedNativeSheet,
      sheetNames,
      deliveries: [],
      accepted: [],
      quarantined: [],
      headerMapping: detected.mapping,
      budgetLines,
      subRateLines,
    };
  }

  throw new Error(
    `${UNSUPPORTED_WORKBOOK_SHEETS_CODE}: Workbook must contain a recognized Client v9 sheet ('Budget Breakdown', 'Daily Delivery Log', 'Executive Dashboard', 'Periodic Reports', 'Year Calendar', 'UNICEF LTA Rates (Ref)'), a Subcontractor v1 sheet ('Subcontractor Rate Card', 'Daily Delivery Log', 'Waybill & Trip Log'), or a legacy sheet ('Waybill & FRC Log', 'Waybill & FRC Compliance', '365-Day Delivery Matrix').`,
  );
}
