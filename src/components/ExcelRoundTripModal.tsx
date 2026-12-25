import { ChangeEvent, useEffect, useState } from 'react';
import { AlertTriangle, Check, Download, FileSpreadsheet, ShieldCheck, Upload, X } from 'lucide-react';
import {
  DailyDelivery,
  MonthlyPlan,
  PortalRole,
  TenantWorkspaceData,
  WaterQualityTest,
  WtsPortalRole,
} from '../types/erp';
import {
  ParsedBeneficiaryReceipt,
  WorkbookAdapterProfile,
  buildBeneficiaryReceiptWorkbookXlsx,
  buildClientBudgetV92WorkbookXlsx,
  buildSubcontractorV12WorkbookXlsx,
  getAllowedAdapterProfilesForRole,
  parseAdapterDeliveriesXlsx,
  parseBeneficiaryReceiptWorkbookXlsx,
} from '../utils/excelAdapters';
import {
  FivePortalExcelDataset,
  buildFivePortalDatasetXlsx,
  getAllowedDatasetsForRole,
  parseFivePortalDatasetXlsx,
} from '../utils/excelFivePortal';
import {
  ParsedBudgetLineRow,
  ParsedSubRateLineRow,
  UNSUPPORTED_WORKBOOK_SHEETS_CODE,
  WorkbookValidationRowError,
  buildClientBudgetWorkbookXlsx,
  buildSubcontractorWorkbookXlsx,
  parseDeliveriesFromXlsxBytes,
} from '../utils/excelWorkbook';
import { normalizeWtsRole } from '../utils/wtsFivePortal';
import {
  MultiSheetManifest,
  buildWorkbookSheetManifest,
} from '../utils/workbookManifest';
import { createIdempotencyKey } from '../hooks/useAsyncLock';
import { useI18n } from '../i18n/I18nContext';
import { useProcessingFeedback } from '../context/ProcessingFeedbackContext';

export function cleanBidiBannerText(text: string): string {
  return text.trim().replace(/^\.+\s*|\s*\.+$/g, '');
}

type TemplateProfile = 'Client_Budget_v9' | 'Subcontractor_Template_v1';
type SyncDataset = 'deliveries' | FivePortalExcelDataset;

interface ExcelRoundTripModalProps {
  workspace: TenantWorkspaceData;
  role: PortalRole;
  portalRole?: WtsPortalRole;
  initialProfile?: WorkbookAdapterProfile;
  selectedClientId?: string;
  selectedSubcontractorId?: string;
  selectedSourceId?: string;
  selectedBeneficiaryId?: number;
  isWriteBlocked: boolean;
  onImportDeliveries: (deliveries: Omit<DailyDelivery, 'id'>[]) => void;
  onImportBudgetLines?: (lines: ParsedBudgetLineRow[]) => void | Promise<void>;
  onImportMonthlyPlans?: (plans: MonthlyPlan[]) => void;
  onImportWaterQualityTests?: (tests: WaterQualityTest[]) => void;
  onImportBeneficiaryReceipts?: (receipts: ParsedBeneficiaryReceipt[]) => void;
  onGlobalSyncRefresh?: () => void | Promise<void>;
  onAuditEvent?: (event: {
    action: string;
    dataset: string;
    outcome: 'allowed' | 'denied';
    reason: string;
  }) => void;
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
  portalRole,
  initialProfile = 'generic_wts',
  selectedClientId = 'all',
  selectedSubcontractorId = 'all',
  selectedSourceId,
  selectedBeneficiaryId,
  isWriteBlocked,
  onImportDeliveries,
  onImportBudgetLines,
  onImportMonthlyPlans,
  onImportWaterQualityTests,
  onImportBeneficiaryReceipts,
  onGlobalSyncRefresh,
  onAuditEvent,
  onClose,
}: ExcelRoundTripModalProps) {
  const { t, dir } = useI18n();
  const { runWithFeedback, setProgress } = useProcessingFeedback();
  const effectivePortalRole: WtsPortalRole = portalRole ?? normalizeWtsRole(role) ?? 'vendor_admin';
  const allowedAdapters = getAllowedAdapterProfilesForRole(effectivePortalRole);
  const resolvedInitialProfile: WorkbookAdapterProfile = allowedAdapters.some(
    (a) => a.id === initialProfile,
  )
    ? initialProfile
    : allowedAdapters[0]?.id ?? 'generic_wts';

  const allowedFivePortalDatasets = getAllowedDatasetsForRole(effectivePortalRole);
  const canUseMatrix =
    effectivePortalRole === 'vendor_admin' ||
    effectivePortalRole === 'client_portal' ||
    effectivePortalRole === 'subcontractor_portal';

  const [adapterProfile, setAdapterProfile] = useState<WorkbookAdapterProfile>(resolvedInitialProfile);
  const [dataset, setDataset] = useState<SyncDataset>(
    canUseMatrix ? 'deliveries' : allowedFivePortalDatasets[0] ?? 'monthly_plans',
  );
  const [clientId, setClientId] = useState<string>(selectedClientId);
  const [subcontractorId, setSubcontractorId] = useState<string>(selectedSubcontractorId);
  const [templateProfile, setTemplateProfile] = useState<TemplateProfile>(
    role === 'subcontractor' ? 'Subcontractor_Template_v1' : 'Client_Budget_v9',
  );

  const [selectedFile, setSelectedFile] = useState<string>('');
  const [selectedFileObj, setSelectedFileObj] = useState<File | null>(null);
  const [manifest, setManifest] = useState<MultiSheetManifest | null>(null);
  const [selectedSheetNames, setSelectedSheetNames] = useState<string[]>([]);
  const [commitSheetSummary, setCommitSheetSummary] = useState<
    Array<{
      sheet_name: string;
      target_module: string;
      imported: number;
      updated: number;
      skipped_readonly: number;
      quarantined: number;
      variance_flags?: string[];
      status: string;
    }>
  >([]);
  const [isCommittingAtomic, setIsCommittingAtomic] = useState(false);
  const [previewRows, setPreviewRows] = useState<Omit<DailyDelivery, 'id'>[] | null>(null);
  const [previewBudgetLines, setPreviewBudgetLines] = useState<ParsedBudgetLineRow[]>([]);
  const [previewSubRateLines, setPreviewSubRateLines] = useState<ParsedSubRateLineRow[]>([]);
  const [previewSheetNames, setPreviewSheetNames] = useState<string[]>([]);
  const [previewReceipts, setPreviewReceipts] = useState<ParsedBeneficiaryReceipt[] | null>(null);
  const [quarantinedRows, setQuarantinedRows] = useState<WorkbookValidationRowError[]>([]);
  const [headerMapping, setHeaderMapping] = useState<Record<string, number>>({});
  const [previewSheet, setPreviewSheet] = useState<string>('');
  const [error, setError] = useState<string | null>(null);
  const [warningMsg, setWarningMsg] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

  // Escape key dismisses modal safely unless an atomic commit write is actively in-flight
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isCommittingAtomic) {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isCommittingAtomic, onClose]);

  const canImport = role === 'wac_admin' || role === 'subcontractor';
  const showSubSelector = effectivePortalRole === 'vendor_admin' || effectivePortalRole === 'subcontractor_portal';
  const showClientSelector = effectivePortalRole === 'vendor_admin' || effectivePortalRole === 'client_portal';

  const matchedClient = workspace.clients.find((c) => c.clientId === clientId);
  const matchedSub = workspace.subcontractors.find((s) => s.subcontractorId === subcontractorId);
  const activeAdapterMeta = allowedAdapters.find((a) => a.id === adapterProfile) ?? allowedAdapters[0];

  function switchAdapter(next: WorkbookAdapterProfile) {
    setAdapterProfile(next);
    setError(null);
    setWarningMsg(null);
    setStatusMsg(null);
    setPreviewRows(null);
    setPreviewBudgetLines([]);
    setPreviewSubRateLines([]);
    setPreviewSheetNames([]);
    setPreviewReceipts(null);
    setQuarantinedRows([]);
    setHeaderMapping({});
    setSelectedFile('');
    onAuditEvent?.({
      action: 'excel.adapter_select',
      dataset: next,
      outcome: 'allowed',
      reason: `Selected workbook profile '${next}' (${effectivePortalRole}).`,
    });
  }

  function handleAdapterExport(target: Exclude<WorkbookAdapterProfile, 'generic_wts'>) {
    setError(null);
    setStatusMsg(null);
    try {
      const scope = {
        role: effectivePortalRole,
        year: 2026,
        clientId: clientId !== 'all' ? clientId : workspace.clients[0]?.clientId,
        subcontractorId:
          subcontractorId !== 'all'
            ? subcontractorId
            : workspace.subcontractors[1]?.subcontractorId ??
              workspace.subcontractors[0]?.subcontractorId,
        beneficiaryId: selectedBeneficiaryId ?? workspace.facilities[0]?.id,
      };
      const result =
        target === 'client_budget_v9_2'
          ? buildClientBudgetV92WorkbookXlsx(workspace, {
              ...scope,
              clientId: clientId !== 'all' ? clientId : undefined,
            })
          : target === 'subcontractor_template_v1_2'
            ? buildSubcontractorV12WorkbookXlsx(workspace, {
                ...scope,
                subcontractorId: subcontractorId !== 'all' ? subcontractorId : undefined,
              })
            : buildBeneficiaryReceiptWorkbookXlsx(workspace, scope);

      triggerBrowserDownload(result.filename, result.bytes);
      setStatusMsg(
        `Exported ${result.filename} (${result.sheetNames.length} sheets: ${result.sheetNames.join(', ')}).`,
      );
      onAuditEvent?.({
        action: 'excel.adapter_export',
        dataset: target,
        outcome: 'allowed',
        reason: `Exported ${result.rowCount} rows via ${target} (${effectivePortalRole}).`,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to export adapter workbook.';
      setError(msg);
      onAuditEvent?.({
        action: 'excel.adapter_export',
        dataset: target,
        outcome: 'denied',
        reason: msg,
      });
    }
  }

  async function handleAdapterImportFile(
    e: ChangeEvent<HTMLInputElement>,
    target: Exclude<WorkbookAdapterProfile, 'generic_wts'>,
  ) {
    setError(null);
    setWarningMsg(null);
    setStatusMsg(null);
    setPreviewRows(null);
    setPreviewBudgetLines([]);
    setPreviewSubRateLines([]);
    setPreviewSheetNames([]);
    setPreviewReceipts(null);
    setQuarantinedRows([]);
    setHeaderMapping({});
    const file = e.target.files?.[0];
    if (!file) return;
    setSelectedFile(file.name);
    setSelectedFileObj(file);
    setManifest(null);
    setSelectedSheetNames([]);
    setCommitSheetSummary([]);
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const scope = {
        role: effectivePortalRole,
        clientId: clientId !== 'all' ? clientId : undefined,
        subcontractorId: subcontractorId !== 'all' ? subcontractorId : undefined,
        beneficiaryId: selectedBeneficiaryId ?? workspace.facilities[0]?.id,
      };
      if (target === 'beneficiary_portal') {
        const res = await parseBeneficiaryReceiptWorkbookXlsx({ bytes, workspace, scope });
        setPreviewReceipts(res.accepted);
        setQuarantinedRows(res.quarantined);
        setHeaderMapping(res.headerMapping);
        setPreviewSheet('Beneficiary Receipt Log');
        setPreviewSheetNames(['Beneficiary Receipt Log']);
        if (res.accepted.length === 0 && res.quarantined.length === 0) {
          setWarningMsg(
            t('excel.emptyDeliveriesWarning', {
              sheets: 1,
              sheet: 'Beneficiary Receipt Log',
            }),
          );
        } else {
          setStatusMsg(
            t('excel.validatedSummary', {
              sheet: 'Beneficiary Receipt Log',
              sheets: 1,
              accepted: res.accepted.length,
              quarantined: res.quarantined.length,
            }),
          );
        }
        onAuditEvent?.({
          action: 'excel.adapter_import',
          dataset: target,
          outcome: 'allowed',
          reason: `Accepted=${res.accepted.length}, quarantined=${res.quarantined.length}`,
        });
      } else {
        const res = await parseAdapterDeliveriesXlsx({
          profile: target,
          bytes,
          filename: file.name,
          workspace,
          scope,
        });
        setPreviewRows(res.accepted);
        setPreviewBudgetLines(res.budgetLines);
        setPreviewSubRateLines(res.subRateLines);
        setPreviewSheetNames(res.sheetNames);
        setQuarantinedRows(res.quarantined);
        setHeaderMapping(res.headerMapping);
        setPreviewSheet(res.sourceSheet);
        const builtManifest = buildWorkbookSheetManifest({
          sheetNames: res.sheetNames,
          sourceSheet: res.sourceSheet,
          role: effectivePortalRole,
          acceptedDeliveriesCount: res.accepted.length,
          quarantinedRows: res.quarantined,
          budgetLines: res.budgetLines,
          subRateLines: res.subRateLines,
        });
        setManifest(builtManifest);
        setSelectedSheetNames(builtManifest.defaultSelectedSheets);
        if (res.accepted.length === 0 && res.quarantined.length === 0) {
          if (res.budgetLines.length > 0) {
            setWarningMsg(
              t('excel.templateDetectedWarning', {
                sheets: res.sheetNames.length,
                facilities: res.budgetLines.length,
                summarySheet: 'Budget Breakdown',
              }),
            );
          } else if (res.subRateLines.length > 0) {
            setWarningMsg(
              t('excel.templateDetectedWarning', {
                sheets: res.sheetNames.length,
                facilities: res.subRateLines.length,
                summarySheet: 'Subcontractor Rate Card',
              }),
            );
          } else {
            setWarningMsg(
              t('excel.emptyDeliveriesWarning', {
                sheets: res.sheetNames.length,
                sheet: res.sourceSheet,
              }),
            );
          }
        } else {
          setStatusMsg(
            t('excel.validatedSummary', {
              sheet: res.sourceSheet,
              sheets: res.sheetNames.length,
              accepted: res.accepted.length,
              quarantined: res.quarantined.length,
            }),
          );
        }
        onAuditEvent?.({
          action: 'excel.adapter_import',
          dataset: target,
          outcome: 'allowed',
          reason: `Accepted=${res.accepted.length}, quarantined=${res.quarantined.length}, budgetLines=${res.budgetLines.length}`,
        });
      }
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : 'Failed to parse adapter workbook';
      const msg = rawMsg.includes(UNSUPPORTED_WORKBOOK_SHEETS_CODE)
        ? t('excel.unsupportedSheetsError')
        : cleanBidiBannerText(rawMsg);
      setError(msg);
      onAuditEvent?.({
        action: 'excel.adapter_import',
        dataset: target,
        outcome: 'denied',
        reason: msg,
      });
    }
  }

  async function handleCommitBudgetLines() {
    if (previewBudgetLines.length === 0 || !onImportBudgetLines) return;
    setError(null);
    setWarningMsg(null);
    try {
      await runWithFeedback(
        async () => {
          await Promise.resolve(onImportBudgetLines(previewBudgetLines));
        },
        {
          label: t('feedback.saving'),
          mode: 'blocking',
          delayShowMs: 0,
          successMessage: t('excel.budgetLinesImported', { count: previewBudgetLines.length }),
        },
      );
      setStatusMsg(t('excel.budgetLinesImported', { count: previewBudgetLines.length }));
      onAuditEvent?.({
        action: 'excel.import_budget_lines',
        dataset: adapterProfile,
        outcome: 'allowed',
        reason: `Imported ${previewBudgetLines.length} Budget Breakdown lines`,
      });
      setPreviewBudgetLines([]);
    } catch (err) {
      setError(cleanBidiBannerText(err instanceof Error ? err.message : 'Budget line import failed'));
    }
  }

  function handleCommitBeneficiaryReceipts() {
    if (!previewReceipts || previewReceipts.length === 0) return;
    setError(null);
    try {
      onImportBeneficiaryReceipts?.(previewReceipts);
      setStatusMsg(`Applied ${previewReceipts.length} scoped beneficiary receipt updates.`);
      onAuditEvent?.({
        action: 'excel.adapter_commit',
        dataset: 'beneficiary_portal',
        outcome: 'allowed',
        reason: `Committed ${previewReceipts.length} beneficiary receipts.`,
      });
      setPreviewReceipts(null);
      setQuarantinedRows([]);
      setHeaderMapping({});
      setSelectedFile('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Beneficiary receipt import blocked.');
    }
  }

  function handleDatasetExport(target: FivePortalExcelDataset) {
    setError(null);
    setStatusMsg(null);
    try {
      const result = buildFivePortalDatasetXlsx(workspace, target, {
        role: effectivePortalRole,
        clientId: clientId !== 'all' ? clientId : workspace.clients[0]?.clientId,
        subcontractorId:
          subcontractorId !== 'all'
            ? subcontractorId
            : workspace.subcontractors[1]?.subcontractorId ??
              workspace.subcontractors[0]?.subcontractorId,
        sourceId: selectedSourceId ?? workspace.waterSources?.[0]?.id,
        beneficiaryId: selectedBeneficiaryId ?? workspace.facilities[0]?.id,
      });
      triggerBrowserDownload(result.filename, result.bytes);
      setStatusMsg(
        `Exported role-redacted ${result.filename} (${result.rowCount} rows, ${result.headers.length} columns).`,
      );
      onAuditEvent?.({
        action: 'excel.export',
        dataset: target,
        outcome: 'allowed',
        reason: `Exported ${result.rowCount} rows (${effectivePortalRole}).`,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to export dataset.';
      setError(msg);
      onAuditEvent?.({ action: 'excel.export', dataset: target, outcome: 'denied', reason: msg });
    }
  }

  async function handleDatasetImportFile(
    e: ChangeEvent<HTMLInputElement>,
    target: 'monthly_plans' | 'water_quality_tests',
  ) {
    setError(null);
    setStatusMsg(null);
    setQuarantinedRows([]);
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const buf = new Uint8Array(await file.arrayBuffer());
      const scope = {
        role: effectivePortalRole,
        clientId: clientId !== 'all' ? clientId : workspace.clients[0]?.clientId,
        sourceId: selectedSourceId ?? workspace.waterSources?.[0]?.id,
      };
      if (target === 'monthly_plans') {
        const res = await parseFivePortalDatasetXlsx<MonthlyPlan>({
          bytes: buf,
          dataset: target,
          workspace,
          scope,
        });
        setQuarantinedRows(res.quarantined);
        if (res.accepted.length > 0 && !isWriteBlocked) {
          onImportMonthlyPlans?.(res.accepted);
        }
        setStatusMsg(
          `Monthly Plans validated: ${res.accepted.length} accepted, ${res.quarantined.length} quarantined.`,
        );
        onAuditEvent?.({
          action: 'excel.import',
          dataset: target,
          outcome: 'allowed',
          reason: `Accepted=${res.accepted.length}, quarantined=${res.quarantined.length}`,
        });
      } else {
        const res = await parseFivePortalDatasetXlsx<WaterQualityTest>({
          bytes: buf,
          dataset: target,
          workspace,
          scope,
        });
        setQuarantinedRows(res.quarantined);
        if (res.accepted.length > 0 && !isWriteBlocked) {
          onImportWaterQualityTests?.(res.accepted);
        }
        setStatusMsg(
          `Water Quality Tests validated: ${res.accepted.length} accepted, ${res.quarantined.length} quarantined.`,
        );
        onAuditEvent?.({
          action: 'excel.import',
          dataset: target,
          outcome: 'allowed',
          reason: `Accepted=${res.accepted.length}, quarantined=${res.quarantined.length}`,
        });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to parse dataset workbook.';
      setError(msg);
      onAuditEvent?.({ action: 'excel.import', dataset: target, outcome: 'denied', reason: msg });
    }
  }

  function handleExport(profile: TemplateProfile = templateProfile) {
    setError(null);
    setStatusMsg(null);
    try {
      const targetClientId = clientId !== 'all' ? clientId : undefined;
      const targetSubId = subcontractorId !== 'all' ? subcontractorId : undefined;
      const matchedContract = targetClientId
        ? workspace.contracts.find((c) => c.clientId === targetClientId)
        : undefined;

      const result =
        profile === 'Client_Budget_v9'
          ? buildClientBudgetWorkbookXlsx(workspace, role, {
              year: 2026,
              clientId: targetClientId,
              contractId: matchedContract?.contractId,
              clientCode: matchedClient?.clientCode,
            })
          : buildSubcontractorWorkbookXlsx(workspace, role, {
              year: 2026,
              subcontractorId: targetSubId,
              vendorCode: matchedSub?.vendorCode,
              clientId: targetClientId,
            });
      triggerBrowserDownload(result.filename, result.bytes);
      setStatusMsg(
        `Exported ${result.filename} (${result.sheetNames.length} sheets: ${result.sheetNames.join(', ')}).`,
      );
      onAuditEvent?.({
        action: 'excel.export',
        dataset: profile,
        outcome: 'allowed',
        reason: `Exported ${result.filename}`,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to export Excel workbook.';
      setError(msg);
      onAuditEvent?.({ action: 'excel.export', dataset: profile, outcome: 'denied', reason: msg });
    }
  }

  async function handleFileChange(e: ChangeEvent<HTMLInputElement>) {
    setError(null);
    setWarningMsg(null);
    setStatusMsg(null);
    setPreviewRows(null);
    setPreviewBudgetLines([]);
    setPreviewSubRateLines([]);
    setPreviewSheetNames([]);
    setQuarantinedRows([]);
    setHeaderMapping({});
    const file = e.target.files?.[0];
    if (!file) return;
    setSelectedFile(file.name);
    setSelectedFileObj(file);
    setManifest(null);
    setSelectedSheetNames([]);
    setCommitSheetSummary([]);
    try {
      const parsed = await runWithFeedback(
        async () => {
          setProgress('Reading workbook bytes...', 25);
          const buf = new Uint8Array(await file.arrayBuffer());
          setProgress('Validating sheets & firewall rules...', 65);
          const targetClientId = clientId !== 'all' ? clientId : undefined;
          const targetSubId = subcontractorId !== 'all' ? subcontractorId : undefined;
          const result = await parseDeliveriesFromXlsxBytes({
            bytes: buf,
            filename: file.name,
            workspace,
            clientId: targetClientId,
            subcontractorId: targetSubId,
            vendorCode: matchedSub?.vendorCode,
            quarantineInvalidRows: true,
          });
          setProgress('Validation complete', 100);
          return result;
        },
        {
          label: t('feedback.syncingExcel'),
          mode: 'blocking',
          delayShowMs: 0,
          successMessage: `Validated ${file.name}`,
        },
      );
      setPreviewSheet(parsed.sourceSheet);
      setPreviewSheetNames(parsed.sheetNames);
      setPreviewRows(parsed.accepted);
      setPreviewBudgetLines(parsed.budgetLines);
      setPreviewSubRateLines(parsed.subRateLines);
      setQuarantinedRows(parsed.quarantined);
      setHeaderMapping(parsed.headerMapping);
      const builtManifest = buildWorkbookSheetManifest({
        sheetNames: parsed.sheetNames,
        sourceSheet: parsed.sourceSheet,
        role: effectivePortalRole,
        acceptedDeliveriesCount: parsed.accepted.length,
        quarantinedRows: parsed.quarantined,
        budgetLines: parsed.budgetLines,
        subRateLines: parsed.subRateLines,
      });
      setManifest(builtManifest);
      setSelectedSheetNames(builtManifest.defaultSelectedSheets);
      if (parsed.accepted.length === 0 && parsed.quarantined.length === 0) {
        if (parsed.budgetLines.length > 0) {
          setWarningMsg(
            t('excel.templateDetectedWarning', {
              sheets: parsed.sheetNames.length,
              facilities: parsed.budgetLines.length,
              summarySheet: 'Budget Breakdown',
            }),
          );
        } else if (parsed.subRateLines.length > 0) {
          setWarningMsg(
            t('excel.templateDetectedWarning', {
              sheets: parsed.sheetNames.length,
              facilities: parsed.subRateLines.length,
              summarySheet: 'Subcontractor Rate Card',
            }),
          );
        } else {
          setWarningMsg(
            t('excel.emptyDeliveriesWarning', {
              sheets: parsed.sheetNames.length,
              sheet: parsed.sourceSheet,
            }),
          );
        }
      } else {
        setStatusMsg(
          t('excel.validatedSummary', {
            sheet: parsed.sourceSheet,
            sheets: parsed.sheetNames.length,
            accepted: parsed.accepted.length,
            quarantined: parsed.quarantined.length,
          }),
        );
      }
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : 'Failed to parse .xlsx file';
      setError(
        rawMsg.includes(UNSUPPORTED_WORKBOOK_SHEETS_CODE)
          ? t('excel.unsupportedSheetsError')
          : cleanBidiBannerText(rawMsg),
      );
    }
  }

  function toggleManifestSheet(sheetName: string) {
    setSelectedSheetNames((prev) =>
      prev.includes(sheetName) ? prev.filter((s) => s !== sheetName) : [...prev, sheetName],
    );
  }

  async function handleAtomicMultiSheetCommit() {
    if (!manifest || selectedSheetNames.length === 0) return;
    setError(null);
    setWarningMsg(null);
    setIsCommittingAtomic(true);
    try {
      await runWithFeedback(
        async () => {
          setProgress('Routing sheets in dependency order...', 30);
          // 1. Call atomic backend multi-sheet import when online & file is available
          if (selectedFileObj) {
            try {
              const form = new FormData();
              form.append('file', selectedFileObj);
              const qs = new URLSearchParams();
              qs.set('selected_sheets', selectedSheetNames.join(','));
              if (clientId && clientId !== 'all') qs.set('client_id', clientId);
              if (subcontractorId && subcontractorId !== 'all') qs.set('subcontractor_id', subcontractorId);
              const res = await fetch(`/api/workbook/import?${qs.toString()}`, {
                method: 'POST',
                credentials: 'include',
                headers: {
                  Accept: 'application/json',
                  'X-Requested-With': 'XMLHttpRequest',
                  'Idempotency-Key': createIdempotencyKey('/api/workbook/import'),
                },
                body: form,
              });
              if (res.ok) {
                const payload = (await res.json()) as {
                  per_sheet?: typeof commitSheetSummary;
                  lta_tamper_warnings?: string[];
                  reconciliation_warnings?: string[];
                };
                if (Array.isArray(payload.per_sheet)) {
                  setCommitSheetSummary(payload.per_sheet);
                }
                const allWarns = [
                  ...(payload.lta_tamper_warnings ?? []),
                  ...(payload.reconciliation_warnings ?? []),
                ];
                if (allWarns.length > 0) {
                  setWarningMsg(allWarns.join(' · '));
                }
              } else {
                const errBody = await res.json().catch(() => ({}));
                throw new Error(String((errBody as { detail?: string }).detail || `HTTP ${res.status}`));
              }
            } catch (apiErr) {
              if (apiErr instanceof Error && apiErr.message.startsWith('HTTP ')) {
                throw apiErr;
              }
              // Offline / preview fallback applies local state slices below
            }
          }

          setProgress('Hydrating workspace state slices...', 75);
          const selLower = new Set(selectedSheetNames.map((s) => s.toLowerCase()));
          if (selLower.has('budget breakdown') && previewBudgetLines.length > 0 && onImportBudgetLines) {
            await Promise.resolve(onImportBudgetLines(previewBudgetLines));
          }
          if (
            previewRows &&
            previewRows.length > 0 &&
            (selLower.has('daily delivery log') ||
              selLower.has('365-day delivery matrix') ||
              selLower.has('waybill & trip log') ||
              selLower.has('waybill & frc log') ||
              selLower.has('waybill & frc compliance'))
          ) {
            onImportDeliveries(previewRows);
          }
          if (onGlobalSyncRefresh) {
            await Promise.resolve(onGlobalSyncRefresh());
          }
          setProgress('Atomic commit complete', 100);
        },
        {
          label: t('feedback.syncingExcel'),
          mode: 'blocking',
          delayShowMs: 0,
          successMessage: `Committed ${selectedSheetNames.length} sheet(s) atomically`,
        },
      );
      setStatusMsg(`Committed ${selectedSheetNames.length} selected sheet(s) atomically from ${selectedFile}`);
      onAuditEvent?.({
        action: 'excel.multisheet_import',
        dataset: adapterProfile,
        outcome: 'allowed',
        reason: `Committed sheets: ${selectedSheetNames.join(', ')}`,
      });
    } catch (err) {
      setError(cleanBidiBannerText(err instanceof Error ? err.message : 'Multi-sheet atomic commit failed'));
    } finally {
      setIsCommittingAtomic(false);
    }
  }

  async function handleCanonicalExport(scope: 'client' | 'subcontractor' | 'full') {
    setError(null);
    setStatusMsg(null);
    const qs = new URLSearchParams();
    qs.set('scope', scope);
    qs.set('year', '2026');
    qs.set('include_extended', 'true');
    if (clientId && clientId !== 'all') qs.set('client_id', clientId);
    if (subcontractorId && subcontractorId !== 'all') qs.set('subcontractor_id', subcontractorId);
    try {
      const res = await fetch(`/api/workbook/export?${qs.toString()}`, {
        method: 'GET',
        credentials: 'include',
        headers: { 'X-Requested-With': 'XMLHttpRequest' },
      });
      if (res.ok) {
        const bytes = new Uint8Array(await res.arrayBuffer());
        const cd = res.headers.get('content-disposition') ?? '';
        const m = cd.match(/filename="([^"]+)"/);
        const filename = m?.[1] ?? `WTS_${scope}_workbook_2026.xlsx`;
        triggerBrowserDownload(filename, bytes);
        setStatusMsg(`${t('excel.canonicalExportDone')}: ${filename}`);
        onAuditEvent?.({
          action: 'workbook.export',
          dataset: scope,
          outcome: 'allowed',
          reason: `Exported canonical ${scope} workbook (${filename})`,
        });
        return;
      }
      if (res.status === 403) {
        throw new Error(t('auth.err.403'));
      }
    } catch (err) {
      if (err instanceof Error && err.message === t('auth.err.403')) {
        setError(err.message);
        return;
      }
    }
    // Offline fallback to client-side canonical builder
    handleExport(scope === 'subcontractor' ? 'Subcontractor_Template_v1' : 'Client_Budget_v9');
  }

  function handleCommitImport() {
    if (!previewRows || previewRows.length === 0) return;
    setError(null);
    try {
      onImportDeliveries(previewRows);
      setStatusMsg(
        `Imported ${previewRows.length} validated delivery records into tenant_${workspace.info.slug?.replace('-', '_')}.`,
      );
      onAuditEvent?.({
        action: 'excel.import',
        dataset: adapterProfile === 'generic_wts' ? 'deliveries' : adapterProfile,
        outcome: 'allowed',
        reason: `Committed ${previewRows.length} rows.`,
      });
      setPreviewRows(null);
      setQuarantinedRows([]);
      setHeaderMapping({});
      setSelectedFile('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Import blocked.');
    }
  }

  const mappingEntries = Object.entries(headerMapping);

  return (
    <div
      dir={dir}
      role="dialog"
      aria-modal="true"
      aria-labelledby="excel-rt-title"
      className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4 overflow-y-auto"
    >
      <div className="w-full max-w-3xl border border-slate-700 rounded-lg bg-[#0F172A] p-6 space-y-5 my-auto max-h-[92vh] overflow-y-auto">
        <div className="flex items-start justify-between gap-4 border-b border-slate-800 pb-4">
          <div className="flex items-center gap-3">
            <div
              className="w-9 h-9 rounded-md flex items-center justify-center text-white shrink-0"
              style={{ backgroundColor: 'var(--brand-primary)' }}
            >
              <FileSpreadsheet className="w-5 h-5" aria-hidden="true" />
            </div>
            <div className="text-start">
              <h3 id="excel-rt-title" className="text-base font-semibold text-slate-50">
                {t('excel.title')}
              </h3>
              <p className="text-xs text-slate-400">
                {t('excel.quarantineNotice')}
              </p>
            </div>
          </div>
          <button
            type="button"
            aria-label={t('common.close')}
            onClick={onClose}
            className="text-slate-400 hover:text-white p-1"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* ONE Canonical Formula-Live Workbook Export Bar (Client / Subcontractor / Full Tenant) */}
        {(effectivePortalRole === 'vendor_admin' ||
          effectivePortalRole === 'client_portal' ||
          effectivePortalRole === 'subcontractor_portal') && (
          <div className="rounded-lg border border-sky-800/60 bg-sky-950/30 p-3.5 flex flex-wrap items-center justify-between gap-3">
            <div className="text-start space-y-0.5">
              <div className="text-xs font-semibold text-sky-200">{t('excel.canonicalExportTitle')}</div>
              <div className="text-[11px] text-slate-400">{t('excel.canonicalExportDesc')}</div>
            </div>
            <div className="flex flex-wrap gap-2">
              {(effectivePortalRole === 'vendor_admin' || effectivePortalRole === 'client_portal') && (
                <button
                  type="button"
                  onClick={() => void handleCanonicalExport('client')}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-medium text-white bg-[#1B54B2] hover:bg-[#174899] whitespace-nowrap"
                >
                  <Download className="w-3.5 h-3.5" aria-hidden="true" />
                  {t('excel.exportClientCanonical')}
                </button>
              )}
              {(effectivePortalRole === 'vendor_admin' || effectivePortalRole === 'subcontractor_portal') && (
                <button
                  type="button"
                  onClick={() => void handleCanonicalExport('subcontractor')}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-medium text-white bg-amber-700 hover:bg-amber-600 whitespace-nowrap"
                >
                  <Download className="w-3.5 h-3.5" aria-hidden="true" />
                  {t('excel.exportSubCanonical')}
                </button>
              )}
              {effectivePortalRole === 'vendor_admin' && (
                <button
                  type="button"
                  onClick={() => void handleCanonicalExport('full')}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-medium text-white bg-emerald-700 hover:bg-emerald-600 whitespace-nowrap"
                >
                  <Download className="w-3.5 h-3.5" aria-hidden="true" />
                  {t('excel.exportFullCanonical')}
                </button>
              )}
            </div>
          </div>
        )}

        {/* Workbook Adapter Profile Selector (Side-by-Side, Role-Gated) */}
        <div className="space-y-2">
          <div className="text-[11px] font-medium uppercase tracking-wider text-slate-400">
            Workbook Adapter Profile ({effectivePortalRole})
          </div>
          <div
            role="tablist"
            aria-label="Workbook adapter profile"
            className="flex flex-wrap gap-1.5"
          >
            {allowedAdapters.map((meta) => {
              const isSelected = adapterProfile === meta.id;
              return (
                <button
                  key={meta.id}
                  type="button"
                  role="tab"
                  aria-selected={isSelected}
                  onClick={() => switchAdapter(meta.id)}
                  className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                    isSelected
                      ? 'text-white'
                      : 'bg-[#0B1120] border border-slate-800 text-slate-300 hover:text-white hover:border-slate-700'
                  }`}
                  style={isSelected ? { backgroundColor: 'var(--brand-primary)' } : undefined}
                >
                  {meta.shortLabel}
                </button>
              );
            })}
          </div>
        </div>

        {/* Restored Side-by-Side Adapter View (client_budget_v9_2 | subcontractor_template_v1_2 | beneficiary_portal) */}
        {adapterProfile !== 'generic_wts' && activeAdapterMeta && (
          <div className="space-y-4">
            <div className="rounded-lg border border-slate-800 bg-[#0B1120] p-4 space-y-3">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="space-y-1">
                  <div className="text-[11px] font-mono text-slate-400">
                    Reference: {activeAdapterMeta.referenceTemplate}
                  </div>
                  <h4 className="text-sm font-semibold text-slate-100">
                    {activeAdapterMeta.label}
                  </h4>
                  <p className="text-xs text-slate-400 flex items-start gap-1.5">
                    <ShieldCheck className="w-3.5 h-3.5 text-emerald-400 shrink-0 mt-0.5" aria-hidden="true" />
                    <span>{cleanBidiBannerText(activeAdapterMeta.redactionSummary)}</span>
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={() => handleAdapterExport(adapterProfile)}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white rounded-md whitespace-nowrap"
                    style={{ backgroundColor: 'var(--brand-primary)' }}
                  >
                    <Download className="w-3.5 h-3.5" aria-hidden="true" />
                    Export {activeAdapterMeta.shortLabel} .xlsx
                  </button>
                  {(adapterProfile === 'client_budget_v9_2' ||
                    adapterProfile === 'subcontractor_template_v1_2') && (
                    <a
                      href={`/api/excel/export-adapter?profile=${
                        adapterProfile === 'client_budget_v9_2'
                          ? 'client_budget_v9_3'
                          : 'subcontractor_v1_2_exact'
                      }&year=2026`}
                      download
                      className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-sky-200 border border-sky-700/70 bg-sky-950/50 hover:bg-sky-900/50 rounded-md whitespace-nowrap"
                    >
                      <Download className="w-3.5 h-3.5" aria-hidden="true" />
                      {adapterProfile === 'client_budget_v9_2'
                        ? t('wb.exportExactV9')
                        : t('wb.exportExactV1')}
                    </a>
                  )}
                </div>
              </div>
              <div className="flex flex-wrap gap-1.5 pt-2 border-t border-slate-800/80">
                {activeAdapterMeta.sheets.map((sheet) => (
                  <span
                    key={sheet}
                    className="text-[11px] font-mono px-2 py-0.5 rounded bg-slate-900 border border-slate-800 text-slate-300"
                  >
                    {sheet}
                  </span>
                ))}
              </div>
            </div>

            {/* Adapter Import Uploader */}
            <div className="space-y-3 border-t border-slate-800 pt-4">
              <h4 className="text-xs font-semibold text-slate-200 uppercase tracking-wider">
                Import {activeAdapterMeta.label} (.xlsx)
              </h4>
              {adapterProfile === 'client_budget_v9_2' &&
              effectivePortalRole === 'client_portal' ? (
                <p className="text-xs text-slate-400 rounded-md border border-slate-800 bg-[#0B1120] px-3.5 py-2.5">
                  Export-only for <code className="font-mono text-slate-200">client_portal</code>. Delivery imports via <code className="font-mono text-slate-200">client_budget_v9_2</code> require <code className="font-mono text-slate-200">vendor_admin</code> privileges.
                </p>
              ) : (
                <>
                  <p className="text-xs text-slate-400">
                    {adapterProfile === 'beneficiary_portal'
                      ? cleanBidiBannerText(t('excel.beneficiaryImportHint'))
                      : cleanBidiBannerText(t('excel.adapterImportHint'))}
                  </p>

                  <label
                    htmlFor="xlsx-adapter-import-input"
                    className="flex items-center justify-between gap-3 px-4 py-3 border border-dashed border-slate-700 hover:border-slate-500 rounded-lg bg-[#0B1120] cursor-pointer text-xs text-slate-300"
                  >
                    <span className="font-mono truncate">
                      {selectedFile || `Choose ${activeAdapterMeta.shortLabel} .xlsx (max 10 MB)...`}
                    </span>
                    <span className="inline-flex items-center gap-1.5 text-slate-200 font-medium shrink-0">
                      <Upload className="w-4 h-4" aria-hidden="true" />
                      Browse .xlsx
                    </span>
                    <input
                      id="xlsx-adapter-import-input"
                      type="file"
                      accept=".xlsx"
                      disabled={isWriteBlocked}
                      onChange={(e) => handleAdapterImportFile(e, adapterProfile)}
                      className="sr-only"
                    />
                  </label>

                  {isWriteBlocked && (
                    <p role="alert" className="text-xs text-red-400">
                      HTTP 402 Billing Gate Active: Exports remain available, but imports are paused until your subscription is settled.
                    </p>
                  )}
                </>
              )}

              {/* Beneficiary Receipt Preview */}
              {previewReceipts && previewReceipts.length > 0 && (
                <div className="border border-slate-800 rounded-md bg-[#0B1120] p-4 space-y-3">
                  <div className="flex items-center justify-between gap-3 text-xs">
                    <span className="font-medium text-slate-200">
                      Ready to apply {previewReceipts.length} scoped beneficiary receipts
                    </span>
                    <button
                      type="button"
                      onClick={handleCommitBeneficiaryReceipts}
                      className="px-3.5 py-1.5 text-xs font-medium text-white rounded-md"
                      style={{ backgroundColor: 'var(--brand-primary)' }}
                    >
                      Apply Accepted Receipts
                    </button>
                  </div>
                  <div className="max-h-36 overflow-y-auto text-[11px] font-mono text-slate-400 divide-y divide-slate-800/70">
                    {previewReceipts.slice(0, 6).map((rc, idx) => (
                      <div key={`${rc.clientWaybillRef}-${idx}`} className="py-1 flex justify-between gap-3">
                        <span>
                          {rc.deliveryDate} · {rc.clientWaybillRef} · Seals:{' '}
                          {rc.sealsIntact ? 'YES' : 'NO'} · FRC {rc.deliveryFrcMgL}
                        </span>
                        <span className="text-emerald-400 uppercase">{rc.beneficiaryStatus}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Delivery Adapter Preview */}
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
                      Commit Accepted Rows
                    </button>
                  </div>
                </div>
              )}

              {quarantinedRows.length > 0 && (
                <div className="border border-amber-800/70 rounded-md bg-amber-950/20 p-4 space-y-2">
                  <div className="flex items-center gap-1.5 text-xs font-medium text-amber-200">
                    <AlertTriangle className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                    Quarantined Rows ({quarantinedRows.length} excluded)
                  </div>
                  <div className="max-h-32 overflow-y-auto text-[11px] divide-y divide-amber-900/40">
                    {quarantinedRows.map((q, idx) => (
                      <div key={`${q.row}-${q.errorCode}-${idx}`} className="py-1.5 flex gap-2">
                        <span className="font-mono text-amber-300 shrink-0">Row {q.row}:</span>
                        <span className="font-mono text-red-300 shrink-0">[{q.errorCode}]</span>
                        <span className="text-slate-300">{q.reason}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </div>
        )}

        {/* Generic WTS 5-Portal Standard View */}
        {adapterProfile === 'generic_wts' && (
          <>
            <div
              role="tablist"
              aria-label="Excel sync dataset"
              className="flex flex-wrap gap-1.5 border-b border-slate-800 pb-3"
            >
              {canUseMatrix && (
                <button
                  type="button"
                  role="tab"
                  aria-selected={dataset === 'deliveries'}
                  onClick={() => {
                    setDataset('deliveries');
                    setError(null);
                    setStatusMsg(null);
                    setQuarantinedRows([]);
                  }}
                  className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                    dataset === 'deliveries'
                      ? 'text-white'
                      : 'bg-[#0B1120] border border-slate-800 text-slate-300 hover:text-white hover:border-slate-700'
                  }`}
                  style={dataset === 'deliveries' ? { backgroundColor: 'var(--brand-primary)' } : undefined}
                >
                  365-Day Deliveries
                </button>
              )}
              {allowedFivePortalDatasets.map((ds) => {
                const label =
                  ds === 'monthly_plans'
                    ? 'Monthly Plans'
                    : ds === 'water_quality_tests'
                      ? 'Water Quality Tests'
                      : 'Settlement Ledger';
                const isActive = dataset === ds;
                return (
                  <button
                    key={ds}
                    type="button"
                    role="tab"
                    aria-selected={isActive}
                    onClick={() => {
                      setDataset(ds);
                      setError(null);
                      setStatusMsg(null);
                      setQuarantinedRows([]);
                    }}
                    className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                      isActive
                        ? 'text-white'
                        : 'bg-[#0B1120] border border-slate-800 text-slate-300 hover:text-white hover:border-slate-700'
                    }`}
                    style={isActive ? { backgroundColor: 'var(--brand-primary)' } : undefined}
                  >
                    {label}
                  </button>
                );
              })}
            </div>

            {dataset !== 'deliveries' && (
              <div className="space-y-4">
                <div className="rounded-lg border border-slate-800 bg-[#0B1120] p-4 space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <h4 className="text-sm font-semibold text-slate-100">
                        {dataset === 'monthly_plans'
                          ? 'Monthly Targets & Achievement Plans (.xlsx)'
                          : dataset === 'water_quality_tests'
                            ? 'Water Quality Lab Certificates (.xlsx)'
                            : 'Settlement Ledger Summary (.xlsx · Export-Only)'}
                      </h4>
                      <p className="text-xs text-slate-400 mt-0.5">
                        Role firewall active for{' '}
                        <span className="font-mono text-slate-200">{effectivePortalRole}</span>. Counterparty IDs, margins, and bank details outside your scope are stripped before serialization.
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => handleDatasetExport(dataset)}
                      className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white rounded-md whitespace-nowrap"
                      style={{ backgroundColor: 'var(--brand-primary)' }}
                    >
                      <Download className="w-3.5 h-3.5" aria-hidden="true" />
                      Export Redacted .xlsx
                    </button>
                  </div>
                </div>

                {((dataset === 'monthly_plans' &&
                  (effectivePortalRole === 'vendor_admin' ||
                    effectivePortalRole === 'client_portal')) ||
                  (dataset === 'water_quality_tests' &&
                    (effectivePortalRole === 'vendor_admin' ||
                      effectivePortalRole === 'water_source_portal'))) && (
                  <div className="space-y-3 border-t border-slate-800 pt-4">
                    <h4 className="text-xs font-semibold text-slate-200 uppercase tracking-wider">
                      Import Validated {dataset === 'monthly_plans' ? 'Monthly Plans' : 'Lab Certificates'} (.xlsx)
                    </h4>
                    <label
                      htmlFor="xlsx-dataset-import-input"
                      className="flex items-center justify-between gap-3 px-4 py-3 border border-dashed border-slate-700 hover:border-slate-500 rounded-lg bg-[#0B1120] cursor-pointer text-xs text-slate-300"
                    >
                      <span className="font-mono truncate">
                        Upload .xlsx for {dataset.replace(/_/g, ' ')} (max 10 MB)...
                      </span>
                      <span className="inline-flex items-center gap-1.5 text-slate-200 font-medium shrink-0">
                        <Upload className="w-4 h-4" aria-hidden="true" />
                        Browse .xlsx
                      </span>
                      <input
                        id="xlsx-dataset-import-input"
                        type="file"
                        accept=".xlsx"
                        disabled={isWriteBlocked}
                        onChange={(e) => handleDatasetImportFile(e, dataset)}
                        className="sr-only"
                      />
                    </label>
                  </div>
                )}

                {quarantinedRows.length > 0 && (
                  <div className="border border-amber-800/70 rounded-md bg-amber-950/20 p-4 space-y-2">
                    <div className="flex items-center gap-1.5 text-xs font-medium text-amber-200">
                      <AlertTriangle className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                      Quarantined Rows ({quarantinedRows.length} excluded)
                    </div>
                    <div className="max-h-36 overflow-y-auto text-[11px] divide-y divide-amber-900/40">
                      {quarantinedRows.map((q, idx) => (
                        <div key={`${q.row}-${q.errorCode}-${idx}`} className="py-1.5 flex gap-2">
                          <span className="font-mono text-amber-300 shrink-0">Row {q.row}:</span>
                          <span className="font-mono text-red-300 shrink-0">[{q.errorCode}]</span>
                          <span className="text-slate-300">{q.reason}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}

            {dataset === 'deliveries' && canUseMatrix && (
              <>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 bg-[#0B1120] border border-slate-800 rounded-lg p-4">
                  {showClientSelector && (
                    <div className="space-y-1">
                      <label htmlFor="xl-client" className="block text-[11px] font-medium text-slate-400">
                        Client Scope
                      </label>
                      <select
                        id="xl-client"
                        value={clientId}
                        onChange={(e) => setClientId(e.target.value)}
                        className="w-full px-2.5 py-1.5 text-xs bg-[#0F172A] border border-slate-700 rounded-md text-slate-100"
                      >
                        <option value="all">All Clients</option>
                        {workspace.clients.map((c) => (
                          <option key={c.clientId} value={c.clientId}>
                            {c.clientCode} — {c.clientName}
                          </option>
                        ))}
                      </select>
                    </div>
                  )}

                  {showSubSelector && (
                    <div className="space-y-1">
                      <label htmlFor="xl-sub" className="block text-[11px] font-medium text-slate-400">
                        Subcontractor / Company
                      </label>
                      <select
                        id="xl-sub"
                        value={subcontractorId}
                        onChange={(e) => setSubcontractorId(e.target.value)}
                        className="w-full px-2.5 py-1.5 text-xs bg-[#0F172A] border border-slate-700 rounded-md text-slate-100"
                      >
                        <option value="all">All Vendors</option>
                        {workspace.subcontractors.map((s) => (
                          <option key={s.subcontractorId} value={s.subcontractorId}>
                            {s.vendorCode} — {s.vendorName}
                          </option>
                        ))}
                      </select>
                    </div>
                  )}

                  <div className="space-y-1">
                    <label htmlFor="xl-profile" className="block text-[11px] font-medium text-slate-400">
                      Template Profile
                    </label>
                    <select
                      id="xl-profile"
                      value={templateProfile}
                      onChange={(e) => setTemplateProfile(e.target.value as TemplateProfile)}
                      className="w-full px-2.5 py-1.5 text-xs bg-[#0F172A] border border-slate-700 rounded-md text-slate-100"
                    >
                      {role !== 'subcontractor' && (
                        <option value="Client_Budget_v9">Client_Budget_v9</option>
                      )}
                      {role !== 'client_who' && (
                        <option value="Subcontractor_Template_v1">Subcontractor_Template_v1</option>
                      )}
                    </select>
                  </div>
                </div>

                <div className="space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h4 className="text-xs font-semibold text-slate-200 uppercase tracking-wider">
                      1. Export Scoped Workbook (.xlsx)
                    </h4>
                    <button
                      type="button"
                      onClick={() => handleExport(templateProfile)}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white rounded-md"
                      style={{ backgroundColor: 'var(--brand-primary)' }}
                    >
                      <Download className="w-3.5 h-3.5" aria-hidden="true" />
                      Export {templateProfile}
                    </button>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    {role !== 'subcontractor' && (
                      <button
                        type="button"
                        onClick={() => {
                          setTemplateProfile('Client_Budget_v9');
                          handleExport('Client_Budget_v9');
                        }}
                        className="text-left border border-slate-700 hover:border-slate-500 rounded-lg bg-[#0B1120] p-4 space-y-2 transition-colors"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-sm font-semibold text-slate-100">
                            Client Budget ({matchedClient?.clientCode ?? 'All Clients'})
                          </span>
                          <Download className="w-4 h-4 text-[#1E8FBC] shrink-0" aria-hidden="true" />
                        </div>
                        <p className="text-xs text-slate-400 leading-relaxed">
                          Client_Budget_v9 profile · 6 sheets: Summary{role === 'wac_admin' ? ' (with Margins)' : ' (Client-scoped)'}, Facilities, Contract Rates, 365-Day Matrix, Waybill/FRC Log, and Client Invoices.
                        </p>
                      </button>
                    )}

                    {role !== 'client_who' && (
                      <button
                        type="button"
                        onClick={() => {
                          setTemplateProfile('Subcontractor_Template_v1');
                          handleExport('Subcontractor_Template_v1');
                        }}
                        className="text-left border border-slate-700 hover:border-slate-500 rounded-lg bg-[#0B1120] p-4 space-y-2 transition-colors"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-sm font-semibold text-slate-100">
                            Vendor Workbook ({matchedSub?.vendorCode ?? 'All Vendors'})
                          </span>
                          <Download className="w-4 h-4 text-emerald-400 shrink-0" aria-hidden="true" />
                        </div>
                        <p className="text-xs text-slate-400 leading-relaxed">
                          Subcontractor_Template_v1 profile · 4 sheets: Rate Card, 365-Day Matrix, Waybill/FRC Compliance, and Payment Certificates.
                        </p>
                      </button>
                    )}
                  </div>
                </div>

                {canImport && (
                  <div className="space-y-3 border-t border-slate-800 pt-4">
                    <h4 className="text-xs font-semibold text-slate-200 uppercase tracking-wider">
                      2. Import Deliveries Workbook (.xlsx)
                    </h4>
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

                    {mappingEntries.length > 0 && (
                      <div className="text-[11px] text-slate-400 flex flex-wrap items-center gap-1.5">
                        <span className="font-medium text-slate-300">Matched headers:</span>
                        {mappingEntries.map(([field, colIdx]) => (
                          <span
                            key={field}
                            className="font-mono px-1.5 py-0.5 rounded bg-slate-800 border border-slate-700 text-slate-200"
                          >
                            {field}: col {colIdx + 1}
                          </span>
                        ))}
                      </div>
                    )}

                    {previewRows && previewRows.length > 0 && (
                      <div className="border border-slate-800 rounded-md bg-[#0B1120] p-4 flex items-center justify-between gap-3 text-xs">
                        <span className="font-medium text-slate-200">
                          Ready to import {previewRows.length} accepted rows from {previewSheet}
                        </span>
                        <button
                          type="button"
                          onClick={handleCommitImport}
                          className="px-3.5 py-1.5 text-xs font-medium text-white rounded-md"
                          style={{ backgroundColor: 'var(--brand-primary)' }}
                        >
                          Commit Accepted Rows
                        </button>
                      </div>
                    )}

                    {quarantinedRows.length > 0 && (
                      <div className="border border-amber-800/70 rounded-md bg-amber-950/20 p-4 space-y-2">
                        <div className="flex items-center gap-1.5 text-xs font-medium text-amber-200">
                          <AlertTriangle className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                          Quarantined Rows ({quarantinedRows.length} excluded)
                        </div>
                        <div className="max-h-36 overflow-y-auto text-[11px] divide-y divide-amber-900/40">
                          {quarantinedRows.map((q, idx) => (
                            <div key={`${q.row}-${q.errorCode}-${idx}`} className="py-1.5 flex gap-2">
                              <span className="font-mono text-amber-300 shrink-0">Row {q.row}:</span>
                              <span className="font-mono text-red-300 shrink-0">[{q.errorCode}]</span>
                              <span className="text-slate-300">{q.reason}</span>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </>
            )}
          </>
        )}

        {/* Dry-Run Multi-Sheet Routing Manifest Table */}
        {manifest && manifest.sheets.length > 0 && (
          <div className="border border-slate-700/80 rounded-lg bg-[#0B1120] overflow-hidden">
            <div className="px-4 py-3 border-b border-slate-800 flex flex-wrap items-center justify-between gap-2">
              <div>
                <h4 className="text-xs font-semibold text-slate-100">
                  Multi-Sheet Routing Manifest ({manifest.sheets.length} sheets)
                </h4>
                <p className="text-[11px] text-slate-400">
                  Toggle writable sheets to apply atomically in dependency order (LTA Verify → Budget → Subcontractor → Waybills → 365-Day Log → Snapshot)
                </p>
              </div>
              {selectedSheetNames.length > 0 && !isWriteBlocked && (
                <button
                  type="button"
                  disabled={isCommittingAtomic}
                  onClick={() => void handleAtomicMultiSheetCommit()}
                  className="px-3.5 py-1.5 text-xs font-semibold text-white rounded-md whitespace-nowrap disabled:opacity-50"
                  style={{ backgroundColor: 'var(--brand-primary)' }}
                >
                  Commit {selectedSheetNames.length} Selected Sheet(s)
                </button>
              )}
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-[11px]">
                <thead>
                  <tr className="border-b border-slate-800 bg-slate-900/70 text-slate-400">
                    <th className="py-2 px-3 w-10 text-center">Apply</th>
                    <th className="py-2 px-3">Sheet Name</th>
                    <th className="py-2 px-3 text-right">Detected Rows</th>
                    <th className="py-2 px-3">Target Module</th>
                    <th className="py-2 px-3">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/60">
                  {manifest.sheets.map((row) => {
                    const checked = selectedSheetNames.includes(row.sheetName);
                    return (
                      <tr key={row.sheetName} className="hover:bg-slate-800/30">
                        <td className="py-2 px-3 text-center">
                          <input
                            type="checkbox"
                            aria-label={`Select sheet ${row.sheetName}`}
                            disabled={!row.writable || isCommittingAtomic}
                            checked={checked}
                            onChange={() => toggleManifestSheet(row.sheetName)}
                          />
                        </td>
                        <td dir="ltr" className="py-2 px-3 font-mono text-slate-100">
                          {row.sheetName}
                        </td>
                        <td dir="ltr" className="py-2 px-3 text-right font-mono tabular-nums text-slate-200">
                          {row.detectedRows}
                        </td>
                        <td dir="ltr" className="py-2 px-3 font-mono text-slate-400">
                          {row.targetModule}
                        </td>
                        <td className="py-2 px-3">
                          <span
                            className={`inline-flex items-center px-2 py-0.5 rounded text-[10px] font-medium ${
                              row.status === 'Ready'
                                ? 'bg-emerald-950/70 text-emerald-300 border border-emerald-700/60'
                                : row.status === 'Quarantined'
                                  ? 'bg-red-950/70 text-red-300 border border-red-700/60'
                                  : row.status === 'Read-Only Check'
                                    ? 'bg-amber-950/60 text-amber-200 border border-amber-700/50'
                                    : 'bg-slate-800 text-slate-400'
                            }`}
                          >
                            {row.status}
                          </span>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            {manifest.derivedWarnings.length > 0 && (
              <div className="px-4 py-2 border-t border-slate-800 bg-amber-950/20 text-[11px] text-amber-200">
                {manifest.derivedWarnings.join(' · ')}
              </div>
            )}
          </div>
        )}

        {/* Atomic Commit Per-Sheet Result Summary */}
        {commitSheetSummary.length > 0 && (
          <div className="border border-emerald-800/60 rounded-md bg-emerald-950/20 p-3.5 space-y-2 text-[11px]">
            <div className="font-semibold text-emerald-200">Per-Sheet Commit Summary</div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 font-mono">
              {commitSheetSummary.map((cs) => (
                <div key={cs.sheet_name} dir="ltr" className="flex items-center justify-between gap-2 rounded bg-slate-900/70 px-2.5 py-1 text-slate-300">
                  <span className="truncate">{cs.sheet_name}</span>
                  <span className="tabular-nums text-emerald-300 shrink-0">
                    +{cs.imported} / ~{cs.updated} / ro:{cs.skipped_readonly} / q:{cs.quarantined}
                    {cs.variance_flags && cs.variance_flags.length > 0 ? ` / var:${cs.variance_flags.length}` : ''}
                  </span>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Detected Budget Breakdown Facilities Preview & Commit */}
        {previewBudgetLines.length > 0 && (
          <div className="border border-sky-800/70 rounded-md bg-sky-950/25 p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-3 text-xs">
              <div className="space-y-0.5">
                <div className="font-medium text-sky-200">
                  {cleanBidiBannerText(
                    t('excel.budgetLinesDetected', { count: previewBudgetLines.length }),
                  )}
                </div>
                {previewSheetNames.length > 0 && (
                  <div className="flex flex-wrap gap-1 pt-1">
                    {previewSheetNames.map((sn) => (
                      <span
                        key={sn}
                        dir="ltr"
                        className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-slate-900 border border-slate-700 text-slate-300"
                      >
                        {sn}
                      </span>
                    ))}
                  </div>
                )}
              </div>
              {onImportBudgetLines && !isWriteBlocked && (
                <button
                  type="button"
                  onClick={() => void handleCommitBudgetLines()}
                  className="px-3.5 py-1.5 text-xs font-medium text-white rounded-md whitespace-nowrap"
                  style={{ backgroundColor: 'var(--brand-primary)' }}
                >
                  {t('excel.importBudgetLinesBtn', { count: previewBudgetLines.length })}
                </button>
              )}
            </div>
            <div className="max-h-36 overflow-y-auto text-[11px] font-mono text-slate-300 divide-y divide-slate-800/70">
              {previewBudgetLines.slice(0, 8).map((bl) => (
                <div key={`${bl.row}-${bl.facilityName}`} className="py-1 flex flex-wrap justify-between gap-2">
                  <span className="truncate">{bl.facilityName}</span>
                  <span dir="ltr" className="text-slate-400 tabular-nums shrink-0">
                    {bl.hubDestination} · {bl.monthlyLiters.toLocaleString('en-US')} L/mo · {bl.durationMonths}m · {bl.kmAsphalt} km
                  </span>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Detected Subcontractor Rate Card Preview */}
        {previewSubRateLines.length > 0 && previewBudgetLines.length === 0 && (
          <div className="border border-emerald-800/60 rounded-md bg-emerald-950/20 p-4 space-y-2">
            <div className="text-xs font-medium text-emerald-200">
              {cleanBidiBannerText(
                t('excel.subRateLinesDetected', { count: previewSubRateLines.length }),
              )}
            </div>
            <div className="max-h-32 overflow-y-auto text-[11px] font-mono text-slate-300 divide-y divide-slate-800/70">
              {previewSubRateLines.slice(0, 6).map((sr) => (
                <div key={`${sr.row}-${sr.facilityName}`} className="py-1 flex flex-wrap justify-between gap-2">
                  <span className="truncate">{sr.facilityName}</span>
                  <span dir="ltr" className="text-slate-400 tabular-nums shrink-0">
                    {sr.governorateArea || '—'} · {sr.assignedMonthlyLiters.toLocaleString('en-US')} L/mo · {sr.durationMonths}m
                  </span>
                </div>
              ))}
            </div>
          </div>
        )}

        {warningMsg && (
          <p
            role="status"
            className="text-xs text-amber-200 bg-amber-950/35 border border-amber-700/60 rounded-md px-3 py-2 flex items-start gap-2 w-full"
          >
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-amber-400" aria-hidden="true" />
            <span>{cleanBidiBannerText(warningMsg)}</span>
          </p>
        )}
        {error && (
          <p
            role="alert"
            className="text-xs text-red-400 bg-red-950/40 border border-red-900/60 rounded-md px-3 py-2"
          >
            {cleanBidiBannerText(error)}
          </p>
        )}
        {statusMsg && (
          <p
            role="status"
            className="text-xs text-emerald-300 bg-emerald-950/40 border border-emerald-900/60 rounded-md px-3 py-2 inline-flex items-center gap-2 w-full"
          >
            <Check className="w-4 h-4 shrink-0" aria-hidden="true" />
            <span>{cleanBidiBannerText(statusMsg)}</span>
          </p>
        )}

        {/* Explicit Modal Footer Cancel / Dismiss */}
        <div className="flex items-center justify-end gap-2 pt-3 border-t border-slate-800">
          <button
            type="button"
            disabled={isCommittingAtomic}
            onClick={onClose}
            className="px-4 py-1.5 text-xs font-medium text-slate-300 hover:text-white border border-slate-700 hover:bg-slate-800 rounded-md disabled:opacity-50"
          >
            {t('common.close')}
          </button>
        </div>
      </div>
    </div>
  );
}
