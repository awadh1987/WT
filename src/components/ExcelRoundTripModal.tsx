import { ChangeEvent, useState } from 'react';
import { Check, Download, FileSpreadsheet, Upload, X } from 'lucide-react';
import { DailyDelivery, PortalRole, TenantWorkspaceData } from '../types/erp';
import {
  buildSubcontractorWorkbookXlsx,
  buildWhoClientWorkbookXlsx,
  parseDeliveriesFromXlsxBytes,
} from '../utils/excelWorkbook';

interface ExcelRoundTripModalProps {
  workspace: TenantWorkspaceData;
  role: PortalRole;
  isWriteBlocked: boolean;
  onImportDeliveries: (deliveries: Omit<DailyDelivery, 'id'>[]) => void;
  onClose: () => void;
}

function triggerBrowserDownload(filename: string, bytes: Uint8Array): void {
  const blob = new Blob([bytes as unknown as BlobPart], {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

export function ExcelRoundTripModal({
  workspace,
  role,
  isWriteBlocked,
  onImportDeliveries,
  onClose,
}: ExcelRoundTripModalProps) {
  const [selectedFile, setSelectedFile] = useState<string>('');
  const [previewRows, setPreviewRows] = useState<Omit<DailyDelivery, 'id'>[] | null>(null);
  const [previewSheet, setPreviewSheet] = useState<string>('');
  const [error, setError] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

  const canImport = role === 'wac_admin' || role === 'subcontractor';

  function handleExport(template: 'who_client' | 'subcontractor') {
    setError(null);
    setStatusMsg(null);
    try {
      const result =
        template === 'who_client'
          ? buildWhoClientWorkbookXlsx(workspace, role, 2026)
          : buildSubcontractorWorkbookXlsx(workspace, role, 2026);
      triggerBrowserDownload(result.filename, result.bytes);
      setStatusMsg(
        `Exported ${result.filename} (${result.sheetNames.length} sheets: ${result.sheetNames.join(', ')}).`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to export Excel workbook.');
    }
  }

  async function handleFileChange(e: ChangeEvent<HTMLInputElement>) {
    setError(null);
    setStatusMsg(null);
    setPreviewRows(null);
    const file = e.target.files?.[0];
    if (!file) return;
    setSelectedFile(file.name);
    try {
      const buf = new Uint8Array(await file.arrayBuffer());
      const parsed = await parseDeliveriesFromXlsxBytes({
        bytes: buf,
        filename: file.name,
        workspace,
      });
      setPreviewSheet(parsed.sourceSheet);
      setPreviewRows(parsed.deliveries);
      setStatusMsg(
        `Validated ${parsed.deliveries.length} delivery rows from "${parsed.sourceSheet}". Review and click Commit Import.`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to parse .xlsx file.');
    }
  }

  function handleCommitImport() {
    if (!previewRows || previewRows.length === 0) return;
    setError(null);
    try {
      onImportDeliveries(previewRows);
      setStatusMsg(
        `Imported ${previewRows.length} validated delivery records into isolated tenant_${workspace.info.slug?.replace('-', '_')}.`,
      );
      setPreviewRows(null);
      setSelectedFile('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Import blocked.');
    }
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="excel-rt-title"
      className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4 overflow-y-auto"
    >
      <div className="w-full max-w-2xl border border-slate-700 rounded-lg bg-[#0F172A] p-6 space-y-6 my-auto">
        <div className="flex items-start justify-between gap-4 border-b border-slate-800 pb-4">
          <div className="flex items-center gap-3">
            <div
              className="w-9 h-9 rounded-md flex items-center justify-center text-white shrink-0"
              style={{ backgroundColor: 'var(--brand-primary)' }}
            >
              <FileSpreadsheet className="w-5 h-5" aria-hidden="true" />
            </div>
            <div>
              <h3 id="excel-rt-title" className="text-base font-semibold text-slate-50">
                Excel Round-Trip (.xlsx) — Export &amp; Validated Import
              </h3>
              <p className="text-xs text-slate-400">
                {role === 'wac_admin'
                  ? 'Role-scoped workbooks matching WHO Yemen Budget Breakdown v9 & Subcontractor Template v1.'
                  : role === 'client_who'
                    ? 'Client-scoped workbook matching WHO Yemen Budget Breakdown v9 (LTA & verified deliveries).'
                    : 'Subcontractor-scoped workbook matching Subcontractor Template v1 (rate card & compliance).'}
              </p>
            </div>
          </div>
          <button
            type="button"
            aria-label="Close Excel round-trip modal"
            onClick={onClose}
            className="text-slate-400 hover:text-white p-1"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Export Section */}
        <div className="space-y-3">
          <h4 className="text-xs font-semibold text-slate-200 uppercase tracking-wider">
            1. Export Role-Scoped Workbook (.xlsx)
          </h4>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            {role !== 'subcontractor' && (
              <button
                type="button"
                onClick={() => handleExport('who_client')}
                className="text-left border border-slate-700 hover:border-slate-500 rounded-lg bg-[#0B1120] p-4 space-y-2 transition-colors"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-sm font-semibold text-slate-100">
                    WHO Yemen Budget Breakdown v9
                  </span>
                  <Download className="w-4 h-4 text-[#1E8FBC] shrink-0" aria-hidden="true" />
                </div>
                <p className="text-xs text-slate-400 leading-relaxed">
                  6 sheets: Executive Summary{role === 'wac_admin' ? ' (with Gross Margin)' : ' (Client-scoped)'}, Facilities, 28 Locked LTA Rates, 365-Day Matrix, Waybill/FRC Log, and Client Invoices.
                </p>
              </button>
            )}

            {role !== 'client_who' && (
              <button
                type="button"
                onClick={() => handleExport('subcontractor')}
                className="text-left border border-slate-700 hover:border-slate-500 rounded-lg bg-[#0B1120] p-4 space-y-2 transition-colors"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-sm font-semibold text-slate-100">
                    Subcontractor Template v1
                  </span>
                  <Download className="w-4 h-4 text-emerald-400 shrink-0" aria-hidden="true" />
                </div>
                <p className="text-xs text-slate-400 leading-relaxed">
                  4 sheets: Subcontractor Rate Card, 365-Day Matrix, Waybill &amp; FRC Compliance, and Subcontractor Invoices (zero LTA rates or margins).
                </p>
              </button>
            )}
          </div>
        </div>

        {/* Import Section (Admin & Subcontractor only) */}
        {canImport && (
          <div className="space-y-3 border-t border-slate-800 pt-5">
            <h4 className="text-xs font-semibold text-slate-200 uppercase tracking-wider">
              2. Import Updated Deliveries Workbook (.xlsx)
            </h4>
            <p className="text-xs text-slate-400">
              Upload a modified <code className="font-mono text-slate-200">.xlsx</code> exported from this workspace. Macros (<code className="font-mono text-slate-300">.xlsm</code>), formula payloads, and foreign-tenant facilities are automatically rejected.
            </p>

            <label
              htmlFor="xlsx-import-input"
              className="flex items-center justify-between gap-3 px-4 py-3 border border-dashed border-slate-700 hover:border-slate-500 rounded-lg bg-[#0B1120] cursor-pointer text-xs text-slate-300"
            >
              <span className="font-mono truncate">
                {selectedFile || 'Choose .xlsx workbook (max 10 MB)...'}
              </span>
              <span className="inline-flex items-center gap-1.5 text-slate-200 font-medium shrink-0">
                <Upload className="w-4 h-4" aria-hidden="true" />
                Browse .xlsx
              </span>
              <input
                id="xlsx-import-input"
                type="file"
                accept=".xlsx"
                onChange={handleFileChange}
                className="sr-only"
              />
            </label>

            {isWriteBlocked && (
              <p role="alert" className="text-xs text-red-400">
                HTTP 402 Billing Gate Active: Read-only Excel exports remain available, but importing deliveries is blocked until your subscription is settled.
              </p>
            )}

            {previewRows && previewRows.length > 0 && (
              <div className="border border-slate-800 rounded-md bg-[#0B1120] p-4 space-y-3">
                <div className="flex items-center justify-between gap-3 text-xs">
                  <span className="font-medium text-slate-200">
                    Ready to import {previewRows.length} rows from {previewSheet}
                  </span>
                  <button
                    type="button"
                    onClick={handleCommitImport}
                    className="px-3.5 py-1.5 text-xs font-medium text-white rounded-md"
                    style={{ backgroundColor: 'var(--brand-primary)' }}
                  >
                    Commit Import
                  </button>
                </div>
                <div className="max-h-36 overflow-y-auto text-[11px] font-mono text-slate-400 divide-y divide-slate-800/70">
                  {previewRows.slice(0, 6).map((row, idx) => (
                    <div key={`${row.facilityId}-${row.deliveryDate}-${idx}`} className="py-1 flex justify-between gap-4">
                      <span>{row.deliveryDate} · Fac #{row.facilityId} · {row.waybillNo}</span>
                      <span className="text-emerald-400 tabular-nums">{row.qtyLiters.toLocaleString()} L</span>
                    </div>
                  ))}
                  {previewRows.length > 6 && (
                    <div className="pt-1 text-slate-500">
                      + {previewRows.length - 6} additional rows validated...
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>
        )}

        {error && (
          <p role="alert" className="text-xs text-red-400 bg-red-950/40 border border-red-900/60 rounded-md px-3 py-2">
            {error}
          </p>
        )}
        {statusMsg && (
          <p role="status" className="text-xs text-emerald-300 bg-emerald-950/40 border border-emerald-900/60 rounded-md px-3 py-2 inline-flex items-center gap-2 w-full">
            <Check className="w-4 h-4 shrink-0" aria-hidden="true" />
            <span>{statusMsg}</span>
          </p>
        )}
      </div>
    </div>
  );
}
