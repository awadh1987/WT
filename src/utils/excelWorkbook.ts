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

interface SheetPayload {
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

function serializeWorkbookToXlsxBytes(sheets: SheetPayload[]): Uint8Array {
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
// Export Builders: WHO Client v9 & Subcontractor v1
// ---------------------------------------------------------------------------

export function buildWhoClientWorkbookXlsx(
  workspace: TenantWorkspaceData,
  role: PortalRole,
  year = 2026,
): { filename: string; bytes: Uint8Array; sheetNames: string[] } {
  if (role === 'subcontractor') {
    throw new Error('HTTP 403 Forbidden: Subcontractor role cannot export WHO Client LTA workbooks.');
  }
  const includeMargins = role === 'wac_admin';
  const kpis = calculateExecutiveKpis({
    facilities: workspace.facilities,
    deliveries: workspace.deliveries,
    subcontractorRates: workspace.subcontractorRates,
    clientInvoices: workspace.clientInvoices,
  });

  const summaryRows: (string | number)[][] = [
    ['Metric', 'Value', 'Notes'],
    ['Organization', workspace.branding.displayName, workspace.info.subdomain ?? ''],
    ['LTA Reference', 'LRPS-9176019', 'Valid until 2028-06-20 (Locked)'],
    ['Active Facilities', workspace.facilities.length, `Isolated tenant_${workspace.info.slug?.replace('-', '_')}`],
    ['Contracted Budget (USD)', kpis.contractedBudgetUsd, 'Total contracted budget'],
    ['Verified Volume (m3)', kpis.verifiedM3, 'WHO-Verified deliveries'],
    ['Delivered Value (USD)', kpis.deliveredUsd, 'Locked LTA pricing'],
    ['Client Invoiced (USD)', kpis.invoicedUsd, `${workspace.clientInvoices.length} invoices`],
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
    ...workspace.facilities.map((f) => [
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
  for (const d of workspace.deliveries) {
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
    ...workspace.facilities.map((f, idx) => {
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

  const facNameMap = new Map(workspace.facilities.map((f) => [f.id, f.name]));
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
      'WHO Status',
      'Remarks',
    ],
    ...workspace.deliveries.map((d) => [
      d.deliveryDate,
      d.facilityId,
      facNameMap.get(d.facilityId) ?? '',
      d.qtyLiters,
      d.waybillNo,
      d.truckPlate,
      d.driverName,
      d.frcMgL ?? '',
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
    ...workspace.clientInvoices.map((inv) => [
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

  return {
    filename: `WHO_Yemen_Water_Trucking_Budget_Breakdown-v9_${workspace.info.slug ?? 'tenant'}_${year}.xlsx`,
    bytes: serializeWorkbookToXlsxBytes(sheets),
    sheetNames: sheets.map((s) => s.title),
  };
}

export function buildSubcontractorWorkbookXlsx(
  workspace: TenantWorkspaceData,
  role: PortalRole,
  year = 2026,
): { filename: string; bytes: Uint8Array; sheetNames: string[] } {
  if (role === 'client_who') {
    throw new Error('HTTP 403 Forbidden: Client role cannot export Subcontractor rate workbooks.');
  }

  const facById = new Map(workspace.facilities.map((f) => [f.id, f]));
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
    ...workspace.subcontractorRates.map((sr) => {
      const fac = facById.get(sr.facilityId);
      return [
        sr.subcontractorName,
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
        fac ? getFacilitySubUnitRate(fac, workspace.subcontractorRates) : 0,
      ];
    }),
  ];

  const cal = build365DayCalendar(year);
  const delLookup = new Map<string, number>();
  for (const d of workspace.deliveries) {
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
    ...workspace.facilities.map((f, idx) => {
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
      'WHO Status',
      'Remarks',
    ],
    ...workspace.deliveries.map((d) => [
      d.deliveryDate,
      d.facilityId,
      facById.get(d.facilityId)?.name ?? '',
      d.qtyLiters,
      d.waybillNo,
      d.truckPlate,
      d.driverName,
      d.frcMgL ?? '',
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
    ...workspace.subcontractorInvoices.map((inv) => [
      inv.invoiceNo,
      inv.periodStart,
      inv.periodEnd,
      inv.totalM3,
      inv.totalUsd,
      inv.paidUsd,
      Math.max(0, Math.round((inv.totalUsd - inv.paidUsd) * 100) / 100),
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

  return {
    filename: `WAC_Subcontractor_Water_Trucking_Template-v1_${workspace.info.slug ?? 'tenant'}_${year}.xlsx`,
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

async function readZipEntries(bytes: Uint8Array): Promise<Map<string, Uint8Array>> {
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

function parseWorksheetXmlRows(xmlText: string, sharedStrings: string[]): string[][] {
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

export async function parseDeliveriesFromXlsxBytes(params: {
  bytes: Uint8Array;
  filename: string;
  workspace: TenantWorkspaceData;
}): Promise<{ sourceSheet: string; deliveries: Omit<DailyDelivery, 'id'>[] }> {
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

  // Map rId -> target path
  const relsMap = new Map<string, string>();
  const relsXml = textDecoder.decode(relsBytes);
  const relRegex = /<Relationship\b[^>]*Id="([^"]+)"[^>]*Target="([^"]+)"/g;
  let relMatch: RegExpExecArray | null;
  while ((relMatch = relRegex.exec(relsXml)) !== null) {
    const target = relMatch[2].startsWith('xl/') ? relMatch[2] : `xl/${relMatch[2].replace(/^\//, '')}`;
    relsMap.set(relMatch[1], target);
  }

  // Map sheet name -> rows
  const sheets = new Map<string, string[][]>();
  const wbXml = textDecoder.decode(wbBytes);
  const sheetRegex = /<sheet\b[^>]*name="([^"]+)"[^>]*r:id="([^"]+)"/g;
  let sMatch: RegExpExecArray | null;
  while ((sMatch = sheetRegex.exec(wbXml)) !== null) {
    const name = xmlUnescape(sMatch[1]);
    const targetPath = relsMap.get(sMatch[2]);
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

  const resolveFacility = (rawId: string, rawName: string): number | null => {
    const cleanName = rawName.trim().toLowerCase();
    const n = Number(rawId);
    if (rawId.trim() !== '' && Number.isInteger(n) && facIdToName.has(n)) {
      if (cleanName && facIdToName.get(n) !== cleanName) {
        return null;
      }
      return n;
    }
    const byName = facNameMap.get(cleanName);
    return byName ?? null;
  };

  const cleanText = (v: string): string => {
    const t = v.trim();
    if (t.startsWith("'") && t.length > 1 && FORMULA_PREFIXES.has(t[1])) {
      return t.slice(1);
    }
    return t;
  };

  const waybillSheetName = sheets.has('Waybill & FRC Log')
    ? 'Waybill & FRC Log'
    : sheets.has('Waybill & FRC Compliance')
    ? 'Waybill & FRC Compliance'
    : null;

  const deliveries: Omit<DailyDelivery, 'id'>[] = [];

  if (waybillSheetName) {
    const rows = sheets.get(waybillSheetName) ?? [];
    for (let i = 1; i < rows.length; i++) {
      const row = rows[i];
      if (!row || row.every((c) => !c || !c.trim())) continue;
      const isoDate = (row[0] ?? '').trim().slice(0, 10);
      if (!ISO_DATE_RE.test(isoDate)) {
        throw new Error(`Row ${i + 1}: invalid ISO delivery date '${isoDate}'.`);
      }
      const facilityId = resolveFacility(row[1] ?? '', row[2] ?? '');
      if (facilityId === null) {
        throw new Error(`Row ${i + 1}: facility '${row[2] || row[1]}' not found in this tenant workspace.`);
      }
      const qtyLiters = Math.round(Number(row[3]));
      if (!Number.isFinite(qtyLiters) || qtyLiters < 0) {
        throw new Error(`Row ${i + 1}: invalid Qty Liters '${row[3]}'.`);
      }
      const rawFrc = (row[7] ?? '').trim();
      const frcMgL = rawFrc !== '' ? Number(rawFrc) : null;
      if (frcMgL !== null && (!Number.isFinite(frcMgL) || frcMgL < 0 || frcMgL > 5)) {
        throw new Error(`Row ${i + 1}: FRC chlorine must be between 0.0 and 5.0 mg/L.`);
      }
      const cleanStr = (row[8] ?? 'Yes').trim().toLowerCase();
      const rawStatus = (row[9] ?? 'Pending').trim();
      const status =
        rawStatus === 'Verified' || rawStatus === 'Rejected' || rawStatus === 'Pending'
          ? rawStatus
          : 'Pending';

      deliveries.push({
        facilityId,
        deliveryDate: isoDate,
        qtyLiters,
        waybillNo: cleanText(row[4] ?? '') || `XLSX-${isoDate.replace(/-/g, '')}-${facilityId}`,
        truckPlate: cleanText(row[5] ?? '') || 'IMPORTED',
        driverName: cleanText(row[6] ?? '') || 'Imported Log',
        frcMgL,
        tankerClean: !['no', 'false', '0', 'flagged'].includes(cleanStr),
        status,
        remarks: cleanText(row[10] ?? '') || undefined,
      });
    }
    return { sourceSheet: waybillSheetName, deliveries };
  }

  if (sheets.has('365-Day Delivery Matrix')) {
    const rows = sheets.get('365-Day Delivery Matrix') ?? [];
    if (rows.length < 5) {
      throw new Error('365-Day Delivery Matrix sheet contains no facility rows.');
    }
    const dateCols: { colIdx: number; isoDate: string }[] = [];
    for (let c = 0; c < rows[0].length; c++) {
      const ds = (rows[0][c] ?? '').trim().slice(0, 10);
      if (ISO_DATE_RE.test(ds)) {
        dateCols.push({ colIdx: c, isoDate: ds });
      }
    }
    for (let r = 4; r < rows.length; r++) {
      const row = rows[r];
      if (!row || row.every((c) => !c)) continue;
      const facilityId = resolveFacility(row[0] ?? '', row[1] ?? '');
      if (facilityId === null) continue;
      for (const { colIdx, isoDate } of dateCols) {
        const qty = Math.round(Number(row[colIdx] ?? '0'));
        if (qty > 0) {
          deliveries.push({
            facilityId,
            deliveryDate: isoDate,
            qtyLiters: qty,
            waybillNo: `XLSX-${isoDate.replace(/-/g, '')}-${facilityId}`,
            truckPlate: 'IMPORTED',
            driverName: 'Matrix Import',
            frcMgL: 0.45,
            tankerClean: true,
            status: 'Pending',
          });
        }
      }
    }
    return { sourceSheet: '365-Day Delivery Matrix', deliveries };
  }

  throw new Error(
    "Workbook must contain 'Waybill & FRC Log', 'Waybill & FRC Compliance', or '365-Day Delivery Matrix'.",
  );
}
