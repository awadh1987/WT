import { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  FileSpreadsheet,
  FileText,
  Lock,
  Printer,
  RefreshCw,
  ShieldCheck,
} from 'lucide-react';
import { TenantWorkspaceData, WtsPortalRole } from '../types/erp';
import {
  FormScopeContext,
  OperationalFormCode,
  buildScopedFormRecords,
  getAllowedFormsForRole,
} from '../utils/operationalForms';
import { useI18n } from '../i18n/I18nContext';
import { EntityActionBar } from './ui/EntityActionBar';

interface OperationalFormsHubProps {
  workspace: TenantWorkspaceData;
  scope: FormScopeContext;
  onLogExport?: (formCode: OperationalFormCode) => void;
  onOpenImport?: (entityHint?: string) => void;
  onNavigateTab?: (tab: string) => void;
}

interface ServerFormPayload {
  form_code: string;
  serial?: string;
  doc_serial?: string;
  generated_at: string;
  tenant?: {
    display_name: string;
    subdomain: string;
    primary_color: string;
    accent_color: string;
    logo_url?: string;
  };
  headers: string[];
  rows: Array<Array<string | number>>;
  records?: Array<Record<string, unknown>>;
}

function downloadBlob(filename: string, blob: Blob) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

function downloadJson(filename: string, data: unknown) {
  downloadBlob(
    filename,
    new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }),
  );
}

/** Generates a deterministic scannable-style SVG verification matrix for official documents. */
function VerificationMatrixSvg({ seed }: { seed: string }) {
  let hash = 2166136261;
  for (let i = 0; i < seed.length; i += 1) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const cells: Array<{ x: number; y: number }> = [];
  const size = 9;
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const isCorner =
        (x < 3 && y < 3) || (x >= size - 3 && y < 3) || (x < 3 && y >= size - 3);
      if (isCorner) {
        const edge =
          x === 0 || y === 0 || x === size - 1 || y === size - 1 ||
          (x === 2 && y < 3) || (y === 2 && x < 3) ||
          (x === size - 3 && y < 3) || (y === 2 && x >= size - 3) ||
          (x === 2 && y >= size - 3) || (y === size - 3 && x < 3) ||
          (x === 1 && y === 1) || (x === size - 2 && y === 1) || (x === 1 && y === size - 2);
        if (edge) cells.push({ x, y });
      } else {
        const bit = ((hash >>> ((x * 5 + y * 7) % 24)) ^ (x * 13 + y * 17)) & 1;
        if (bit === 1) cells.push({ x, y });
      }
    }
  }
  return (
    <svg
      viewBox={`0 0 ${size} ${size}`}
      className="w-12 h-12 rounded border border-slate-700 bg-white p-1 shrink-0 print:border-slate-400"
      aria-hidden="true"
    >
      {cells.map((c) => (
        <rect key={`${c.x}-${c.y}`} x={c.x} y={c.y} width={0.92} height={0.92} fill="#0F172A" />
      ))}
    </svg>
  );
}

function getFormKeyPrefix(code: OperationalFormCode): string {
  return code.toLowerCase().replace('-', '');
}

function getTargetTabForForm(code: OperationalFormCode, role: WtsPortalRole): string {
  if (code === 'F-01' || code === 'F-04') {
    return role === 'subcontractor_portal' ? 'subcontractor-home' : 'control-plane';
  }
  if (code === 'F-02') {
    return role === 'water_source_portal' ? 'source-home' : 'control-plane';
  }
  if (code === 'F-03' || code === 'F-08') {
    return role === 'beneficiary_portal' ? 'beneficiary-home' : 'workbook';
  }
  if (code === 'F-05' || code === 'F-06' || code === 'F-07') {
    if (role === 'beneficiary_portal') return 'beneficiary-home';
    if (role === 'water_source_portal') return 'source-home';
    return 'waybill-log';
  }
  return role === 'vendor_admin' ? 'client-invoices' : 'client-home';
}

function getRoleLabelKey(role: WtsPortalRole): string {
  switch (role) {
    case 'vendor_admin':
      return 'forms.role.vendor_admin';
    case 'client_portal':
      return 'forms.role.client_portal';
    case 'subcontractor_portal':
      return 'forms.role.subcontractor_portal';
    case 'water_source_portal':
      return 'forms.role.water_source_portal';
    case 'beneficiary_portal':
      return 'forms.role.beneficiary_portal';
    default:
      return 'forms.role.vendor_admin';
  }
}

export function OperationalFormsHub({
  workspace,
  scope,
  onLogExport,
  onOpenImport,
  onNavigateTab,
}: OperationalFormsHubProps) {
  const { t, dir, locale } = useI18n();
  const allowedForms = useMemo(() => getAllowedFormsForRole(scope.role), [scope.role]);
  const [selectedCode, setSelectedCode] = useState<OperationalFormCode>(
    allowedForms[0]?.code ?? 'F-06',
  );
  const [serverData, setServerData] = useState<ServerFormPayload | null>(null);
  const [loadingServer, setLoadingServer] = useState(false);
  const [exportingType, setExportingType] = useState<'pdf' | 'csv' | null>(null);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);
  const [errorNotice, setErrorNotice] = useState<string | null>(null);

  const activeForm =
    allowedForms.find((f) => f.code === selectedCode) ?? allowedForms[0];

  const records = useMemo(
    () => buildScopedFormRecords(workspace, scope),
    [workspace, scope],
  );

  // Live PostgreSQL hydration for the active form (falls back smoothly to client workspace state)
  useEffect(() => {
    if (!activeForm) return;
    let cancelled = false;
    setLoadingServer(true);
    setErrorNotice(null);
    const qs = new URLSearchParams({ lang: locale });
    if (scope.clientId && scope.clientId !== 'all') qs.set('client_id', scope.clientId);
    if (scope.subcontractorId && scope.subcontractorId !== 'all') {
      qs.set('subcontractor_id', scope.subcontractorId);
    }
    fetch(`/api/forms/${encodeURIComponent(activeForm.code)}/data?${qs.toString()}`, {
      credentials: 'include',
      headers: { Accept: 'application/json' },
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: ServerFormPayload | null) => {
        if (!cancelled && data && Array.isArray(data.headers) && Array.isArray(data.rows)) {
          setServerData(data);
        } else if (!cancelled) {
          setServerData(null);
        }
      })
      .catch(() => {
        if (!cancelled) setServerData(null);
      })
      .finally(() => {
        if (!cancelled) setLoadingServer(false);
      });
    return () => {
      cancelled = true;
    };
  }, [activeForm, locale, scope.clientId, scope.subcontractorId]);

  if (!activeForm) {
    return (
      <div
        dir={dir}
        className="rounded-lg border border-slate-800 bg-[#0F172A] p-8 text-center text-sm text-slate-400"
      >
        {t('forms.noneAuthorized')}
      </div>
    );
  }

  const formKey = getFormKeyPrefix(activeForm.code);
  const localizedTitle = t(`forms.${formKey}.title`);
  const localizedDesc = t(`forms.${formKey}.desc`);
  const localizedRedaction = t(`forms.${formKey}.redaction`);
  const todayIso = new Date().toISOString().slice(0, 10);
  const docSerial =
    serverData?.doc_serial ??
    serverData?.serial ??
    `DOC-${activeForm.code.replace('-', '')}-${todayIso.slice(0, 4)}-0001`;
  const companyDisplayName =
    serverData?.tenant?.display_name || workspace.branding.displayName;
  const companySubdomain =
    serverData?.tenant?.subdomain || workspace.info.subdomain || 'wts-ye.online';
  const companyLogoUrl = serverData?.tenant?.logo_url || workspace.branding.logoUrl;
  const monogram = companyDisplayName
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]?.toUpperCase() ?? '')
    .join('') || 'WT';

  const canAddOrImport = scope.role !== 'beneficiary_portal' || activeForm.code === 'F-06';

  function handleAddForActiveForm() {
    const target = getTargetTabForForm(activeForm.code, scope.role);
    onNavigateTab?.(target);
  }

  function handleImportForActiveForm() {
    onOpenImport?.(`${activeForm.code} — ${localizedTitle}`);
  }

  async function handleDownloadServerFile(kind: 'pdf' | 'csv') {
    setErrorNotice(null);
    setStatusNotice(null);
    setExportingType(kind);
    try {
      const qs = new URLSearchParams({ lang: locale });
      if (scope.clientId && scope.clientId !== 'all') qs.set('client_id', scope.clientId);
      if (scope.subcontractorId && scope.subcontractorId !== 'all') {
        qs.set('subcontractor_id', scope.subcontractorId);
      }
      const res = await fetch(
        `/api/forms/${encodeURIComponent(activeForm.code)}/export-${kind}?${qs.toString()}`,
        {
          credentials: 'include',
          headers: { 'X-Requested-With': 'XMLHttpRequest' },
        },
      );
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(String((err as { detail?: string }).detail || `HTTP ${res.status}`));
      }
      const bytes = await res.blob();
      const disp = res.headers.get('content-disposition') ?? '';
      const match = disp.match(/filename="([^"]+)"/);
      const filename =
        match?.[1] ??
        `${workspace.info.slug ?? 'tenant'}_${activeForm.code}_${todayIso}.${kind}`;
      downloadBlob(filename, bytes);
      setStatusNotice(`${t('forms.exportReady')}: ${filename}`);
      onLogExport?.(activeForm.code);
    } catch (err) {
      setErrorNotice(err instanceof Error ? err.message : t('feedback.error'));
    } finally {
      setExportingType(null);
    }
  }

  function handleExportJson() {
    let payload: unknown = serverData?.rows?.length ? serverData.rows : {};
    if (!serverData?.rows?.length) {
      if (activeForm.code === 'F-01' || activeForm.code === 'F-04') payload = records.tankers;
      else if (activeForm.code === 'F-02') {
        payload = { sources: records.sources, qualityTests: records.qualityTests };
      } else if (activeForm.code === 'F-03' || activeForm.code === 'F-08') {
        payload = records.plans;
      } else if (activeForm.code === 'F-09') {
        payload = records.f09Trips.filter((row) => row.eligible);
      } else {
        payload = records.trips;
      }
    }

    downloadJson(
      `${workspace.info.slug ?? 'tenant'}_${activeForm.code}_${scope.role}.json`,
      {
        form: activeForm.code,
        serial: docSerial,
        title: localizedTitle,
        roleScope: scope.role,
        generatedAt: new Date().toISOString(),
        records: payload,
      },
    );
    onLogExport?.(activeForm.code);
  }

  const useServerRows = Boolean(serverData && serverData.rows.length > 0);

  function renderEmptyState() {
    return (
      <div className="py-10 px-4 text-center space-y-3">
        <div className="text-sm font-medium text-slate-300 print:text-slate-700">
          {t('forms.emptyTitle', { code: activeForm.code })}
        </div>
        <p className="text-xs text-slate-400 print:text-slate-600 max-w-md mx-auto">
          {t('forms.emptyBody')}
        </p>
        <div className="print:hidden">
          <EntityActionBar
            variant="empty-state"
            addLabel={t('forms.addRecord')}
            importLabel={t('actionBar.importCsvXlsx')}
            onAdd={onNavigateTab ? handleAddForActiveForm : undefined}
            onImport={onOpenImport ? handleImportForActiveForm : undefined}
            canAdd={canAddOrImport && Boolean(onNavigateTab)}
            canImport={canAddOrImport && Boolean(onOpenImport)}
          />
        </div>
      </div>
    );
  }

  return (
    <div dir={dir} className="space-y-5">
      {/* Header & Print / Official Export Controls */}
      <div className="flex flex-wrap items-start justify-between gap-4 print:hidden">
        <div className="text-start space-y-0.5">
          <div className="text-xs font-mono text-slate-400 dir-ltr inline-flex items-center gap-2">
            <span>F-01 – F-09</span>
            <span>·</span>
            <span>{t(getRoleLabelKey(scope.role))}</span>
          </div>
          <h2 className="text-2xl font-semibold text-slate-50">{t('forms.title')}</h2>
          <p className="text-xs text-slate-400">{t('forms.subtitle')}</p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <EntityActionBar
            size="sm"
            addLabel={t('forms.addRecord')}
            importLabel={t('actionBar.importCsvXlsx')}
            onAdd={onNavigateTab ? handleAddForActiveForm : undefined}
            onImport={onOpenImport ? handleImportForActiveForm : undefined}
            canAdd={canAddOrImport && Boolean(onNavigateTab)}
            canImport={canAddOrImport && Boolean(onOpenImport)}
          />
          <button
            type="button"
            disabled={exportingType !== null}
            onClick={() => void handleDownloadServerFile('csv')}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-emerald-200 border border-emerald-700/70 bg-emerald-950/30 hover:bg-emerald-900/40 rounded-md disabled:opacity-50"
          >
            <FileSpreadsheet className="w-3.5 h-3.5" aria-hidden="true" />
            {exportingType === 'csv' ? t('forms.exporting') : t('forms.exportCsv')}
          </button>
          <button
            type="button"
            disabled={exportingType !== null}
            onClick={() => void handleDownloadServerFile('pdf')}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white rounded-md disabled:opacity-50"
            style={{ backgroundColor: 'var(--brand-primary)' }}
          >
            <Download className="w-3.5 h-3.5" aria-hidden="true" />
            {exportingType === 'pdf' ? t('forms.exporting') : t('forms.downloadBrandedPdf')}
          </button>
          <button
            type="button"
            onClick={() => {
              onLogExport?.(activeForm.code);
              window.print();
            }}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-slate-200 border border-slate-700 hover:bg-slate-800 rounded-md"
          >
            <Printer className="w-3.5 h-3.5" aria-hidden="true" />
            {t('forms.printSavePdf')}
          </button>
          <button
            type="button"
            onClick={handleExportJson}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-slate-300 border border-slate-700 hover:bg-slate-800 rounded-md"
          >
            <FileText className="w-3.5 h-3.5" aria-hidden="true" />
            JSON
          </button>
        </div>
      </div>

      {statusNotice && (
        <div className="print:hidden rounded-lg border border-emerald-700/70 bg-emerald-950/40 px-4 py-2.5 text-xs text-emerald-200 flex items-center gap-2 text-start">
          <CheckCircle2 className="w-4 h-4 shrink-0" aria-hidden="true" />
          <span>{statusNotice}</span>
        </div>
      )}
      {errorNotice && (
        <div className="print:hidden rounded-lg border border-red-800/80 bg-red-950/40 px-4 py-2.5 text-xs text-red-200 flex items-center gap-2 text-start">
          <AlertTriangle className="w-4 h-4 shrink-0" aria-hidden="true" />
          <span>{errorNotice}</span>
        </div>
      )}

      {/* Localized Form Selector Strip */}
      <div
        className="flex flex-wrap gap-1.5 print:hidden"
        role="tablist"
        aria-label={t('forms.title')}
      >
        {allowedForms.map((form) => {
          const active = activeForm.code === form.code;
          const fk = getFormKeyPrefix(form.code);
          return (
            <button
              key={form.code}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => {
                setSelectedCode(form.code);
                setStatusNotice(null);
                setErrorNotice(null);
              }}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-medium whitespace-nowrap transition-colors border ${
                active
                  ? 'text-white border-transparent shadow-sm'
                  : 'bg-[#0F172A] text-slate-300 border-slate-800 hover:border-slate-600'
              }`}
              style={active ? { backgroundColor: 'var(--brand-primary)' } : undefined}
            >
              <span className="font-mono dir-ltr">{form.code}</span>
              <span>{t(`forms.${fk}.short`)}</span>
            </button>
          );
        })}
      </div>

      {/* Official Tenant-Branded Printable Document Sheet */}
      <article className="rounded-xl border border-slate-700 bg-[#0F172A] print:bg-white print:text-slate-900 print:border-slate-300 print:shadow-none overflow-hidden shadow-xl">
        {/* Official Brand Top Ribbon */}
        <div
          className="h-2 w-full"
          style={{
            background:
              'linear-gradient(90deg, var(--brand-primary, #1B4F72) 0%, var(--brand-accent, #1E8FBC) 100%)',
          }}
        />

        {/* Official Tenant Letterhead */}
        <header className="px-6 py-5 border-b border-slate-800 print:border-slate-300 flex flex-wrap items-start justify-between gap-4 bg-[#0B1120]/70 print:bg-white">
          <div className="flex items-start gap-4 text-start min-w-0">
            {companyLogoUrl ? (
              <img
                src={companyLogoUrl}
                alt={companyDisplayName}
                className="w-12 h-12 rounded-lg object-contain bg-white p-1 border border-slate-700 print:border-slate-300 shrink-0"
              />
            ) : (
              <div
                className="w-12 h-12 rounded-lg flex items-center justify-center text-white font-bold text-base shrink-0 shadow-inner"
                style={{ backgroundColor: 'var(--brand-primary)' }}
              >
                {monogram}
              </div>
            )}
            <div className="space-y-1 min-w-0">
              <div className="flex flex-wrap items-center gap-2 text-xs text-sky-400 print:text-slate-700">
                <span className="font-mono font-bold px-2 py-0.5 rounded bg-sky-950/70 border border-sky-700/60 print:bg-slate-100 print:border-slate-300 dir-ltr">
                  {activeForm.code}
                </span>
                <span className="font-semibold text-slate-200 print:text-slate-900 truncate">
                  {companyDisplayName}
                </span>
                <span className="text-[10px] uppercase tracking-wider px-1.5 py-0.5 rounded bg-slate-800 text-slate-300 print:bg-slate-100 print:text-slate-700">
                  {t('forms.officialDocument')}
                </span>
              </div>
              <h3 className="text-lg sm:text-xl font-semibold text-slate-50 print:text-slate-900">
                {localizedTitle}
              </h3>
              <p className="text-xs text-slate-400 print:text-slate-600">{localizedDesc}</p>
            </div>
          </div>

          <div className="flex items-start gap-3">
            <div className="text-end text-[11px] text-slate-300 print:text-slate-700 space-y-1">
              <div className="flex items-center justify-end gap-1.5">
                <span className="text-slate-400 print:text-slate-500">{t('forms.docSerial')}</span>
                <span className="font-mono font-semibold text-sky-300 print:text-slate-900 dir-ltr">
                  {docSerial}
                </span>
              </div>
              <div className="flex items-center justify-end gap-1.5">
                <span className="text-slate-400 print:text-slate-500">{t('forms.subdomainLabel')}</span>
                <span className="font-mono dir-ltr">{companySubdomain}</span>
              </div>
              <div className="flex items-center justify-end gap-1.5">
                <span className="text-slate-400 print:text-slate-500">{t('forms.roleLabel')}</span>
                <span>{t(getRoleLabelKey(scope.role))}</span>
              </div>
              <div className="flex items-center justify-end gap-1.5">
                <span className="text-slate-400 print:text-slate-500">{t('forms.dateLabel')}</span>
                <span className="font-mono dir-ltr">{todayIso}</span>
              </div>
            </div>
            <VerificationMatrixSvg seed={`${docSerial}|${companySubdomain}|${todayIso}`} />
          </div>
        </header>

        {/* Firewall & Live Hydration Strip */}
        <div className="px-6 py-2.5 bg-slate-900/60 print:bg-slate-100 border-b border-slate-800 print:border-slate-300 flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-300 print:text-slate-700">
          <div className="flex items-center gap-2 text-start">
            <ShieldCheck className="w-3.5 h-3.5 text-emerald-400 print:text-emerald-700 shrink-0" aria-hidden="true" />
            <span>{localizedRedaction}</span>
          </div>
          {loadingServer && (
            <span className="print:hidden inline-flex items-center gap-1 text-sky-300">
              <RefreshCw className="w-3 h-3 animate-spin" aria-hidden="true" />
              {t('forms.syncingLive')}
            </span>
          )}
        </div>

        {/* Form Body */}
        <div className="p-6 overflow-x-auto">
          {useServerRows && serverData ? (
            <div className="space-y-4">
              {activeForm.code === 'F-09' && (
                <div className="rounded-md border border-slate-800 bg-[#0B1120] print:bg-slate-50 px-4 py-3 text-xs text-slate-300 print:text-slate-700 flex items-center gap-2 text-start">
                  <Lock className="w-4 h-4 text-amber-400 print:text-amber-700 shrink-0" aria-hidden="true" />
                  <span>{t('forms.f09GateBanner')}</span>
                </div>
              )}
              <table className="w-full text-start text-xs border-collapse">
                <thead className="text-slate-300 print:text-slate-900 bg-slate-900/70 print:bg-slate-100 border-b border-slate-700 print:border-slate-300">
                  <tr>
                    {serverData.headers.map((headerLabel, hIdx) => (
                      <th key={`hdr-${hIdx}`} className="py-2.5 px-3 font-semibold text-start whitespace-nowrap">
                        {headerLabel}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/80 print:divide-slate-200">
                  {serverData.rows.map((rowCells, rIdx) => (
                    <tr
                      key={`srv-${rIdx}`}
                      className="hover:bg-slate-800/30 print:hover:bg-transparent"
                    >
                      {rowCells.map((cell, cIdx) => (
                        <td
                          key={`cell-${rIdx}-${cIdx}`}
                          className="py-2.5 px-3 text-slate-100 print:text-slate-900 tabular-nums whitespace-nowrap"
                        >
                          {cell === null || cell === undefined || cell === '' ? '—' : String(cell)}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <>
              {activeForm.code === 'F-01' && (
                records.tankers.length === 0 ? (
                  renderEmptyState()
                ) : (
                  <table className="w-full text-start text-xs">
                    <thead className="text-slate-400 print:text-slate-700 border-b border-slate-800 print:border-slate-300">
                      <tr>
                        <th className="py-2 pe-4 font-medium text-start">{t('forms.col.plateNo')}</th>
                        <th className="py-2 pe-4 font-medium text-start">{t('forms.col.code')}</th>
                        <th className="py-2 pe-4 font-medium text-start">{t('forms.col.capacity')}</th>
                        <th className="py-2 pe-4 font-medium text-start">{t('forms.col.tankLining')}</th>
                        <th className="py-2 pe-4 font-medium text-start">{t('forms.col.fleetRole')}</th>
                        <th className="py-2 pe-4 font-medium text-start">{t('forms.col.f01Status')}</th>
                        <th className="py-2 pe-4 font-medium text-start">{t('forms.col.f01Due')}</th>
                        <th className="py-2 font-medium text-start">{t('forms.col.isolation')}</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-800/80 print:divide-slate-200">
                      {records.tankers.map((tk) => (
                        <tr key={tk.id}>
                          <td className="py-2.5 pe-4 font-mono text-slate-100 print:text-slate-900">{tk.plateNo}</td>
                          <td className="py-2.5 pe-4 font-mono text-slate-400">{tk.internalCode ?? '—'}</td>
                          <td className="py-2.5 pe-4 tabular-nums">{tk.capacityM3} m³</td>
                          <td className="py-2.5 pe-4">{tk.tankMaterial ?? t('forms.val.standard')}</td>
                          <td className="py-2.5 pe-4">{tk.isBackupFleet ? t('forms.val.backup') : t('forms.val.primary')}</td>
                          <td className="py-2.5 pe-4 uppercase font-medium">
                            <span className={tk.quarterlyF01Status === 'pass' ? 'text-emerald-300 print:text-emerald-700' : 'text-red-300 print:text-red-700'}>
                              {tk.quarterlyF01Status === 'pass' ? t('forms.val.pass') : t('forms.val.fail')}
                            </span>
                          </td>
                          <td className="py-2.5 pe-4 font-mono dir-ltr">{tk.quarterlyF01Due ?? '—'}</td>
                          <td className="py-2.5">{tk.active ? t('forms.val.cleared') : t('forms.val.isolated')}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )
              )}

              {activeForm.code === 'F-02' && (
                records.sources.length === 0 ? (
                  renderEmptyState()
                ) : (
                  <table className="w-full text-start text-xs">
                    <thead className="text-slate-400 print:text-slate-700 border-b border-slate-800 print:border-slate-300">
                      <tr>
                        <th className="py-2 pe-4 font-medium text-start">{t('forms.col.sourceCode')}</th>
                        {scope.role !== 'client_portal' && (
                          <th className="py-2 pe-4 font-medium text-start">{t('forms.col.sourceName')}</th>
                        )}
                        <th className="py-2 pe-4 font-medium text-start">{t('forms.col.governorate')}</th>
                        {scope.role !== 'client_portal' && (
                          <th className="py-2 pe-4 font-medium text-start">{t('forms.col.permit')}</th>
                        )}
                        <th className="py-2 pe-4 font-medium text-start">{t('forms.col.dailyCap')}</th>
                        {scope.role === 'vendor_admin' && (
                          <th className="py-2 pe-4 font-medium text-start">{t('forms.col.ownerCost')}</th>
                        )}
                        <th className="py-2 font-medium text-start">{t('forms.col.approval')}</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-800/80 print:divide-slate-200">
                      {records.sources.map((s) => (
                        <tr key={s.id}>
                          <td className="py-2.5 pe-4 font-mono text-slate-100 print:text-slate-900">{s.code}</td>
                          {scope.role !== 'client_portal' && (
                            <td className="py-2.5 pe-4 text-slate-200 print:text-slate-900">{s.name}</td>
                          )}
                          <td className="py-2.5 pe-4">{s.governorate}</td>
                          {scope.role !== 'client_portal' && (
                            <td className="py-2.5 pe-4 font-mono text-slate-300 print:text-slate-700">
                              {s.authorityApprovalNo ?? t('forms.val.pending')}
                            </td>
                          )}
                          <td className="py-2.5 pe-4 tabular-nums">{s.dailyCapacityM3} m³/d</td>
                          {scope.role === 'vendor_admin' && (
                            <td className="py-2.5 pe-4 text-slate-300 print:text-slate-700">
                              {s.ownerName} (${Number(s.costPerM3Usd ?? 0).toFixed(2)}/m³)
                            </td>
                          )}
                          <td className="py-2.5 font-medium">
                            {s.approvalStatus === 'approved' ? t('forms.val.approved') : t('forms.val.pending')}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )
              )}

              {(activeForm.code === 'F-03' || activeForm.code === 'F-08') && (
                records.plans.length === 0 ? (
                  renderEmptyState()
                ) : (
                  <table className="w-full text-start text-xs">
                    <thead className="text-slate-400 print:text-slate-700 border-b border-slate-800 print:border-slate-300">
                      <tr>
                        <th className="py-2 pe-4 font-medium text-start">{t('forms.col.month')}</th>
                        <th className="py-2 pe-4 font-medium text-start">{t('forms.col.beneficiaryFacility')}</th>
                        <th className="py-2 pe-4 font-medium text-start">{t('forms.col.approvedSource')}</th>
                        <th className="py-2 pe-4 font-medium text-start">{t('forms.col.targetL')}</th>
                        <th className="py-2 pe-4 font-medium text-start">{t('forms.col.confirmedL')}</th>
                        <th className="py-2 pe-4 font-medium text-start">{t('forms.col.achievement')}</th>
                        <th className="py-2 font-medium text-start">{t('forms.col.status')}</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-800/80 print:divide-slate-200">
                      {records.plans.map((p) => (
                        <tr key={p.id}>
                          <td className="py-2.5 pe-4 font-mono dir-ltr">{p.monthYyyyMm}</td>
                          <td className="py-2.5 pe-4 text-slate-100 print:text-slate-900">{p.beneficiaryName}</td>
                          <td className="py-2.5 pe-4 font-mono">{p.sourceCode}</td>
                          <td className="py-2.5 pe-4 tabular-nums">{p.targetLiters.toLocaleString()} L</td>
                          <td className="py-2.5 pe-4 tabular-nums">{p.deliveredLiters.toLocaleString()} L</td>
                          <td className="py-2.5 pe-4 tabular-nums font-semibold text-sky-300 print:text-sky-800">
                            {p.achievementPct}%
                          </td>
                          <td className="py-2.5">
                            {p.status === 'completed'
                              ? t('forms.val.completed')
                              : p.status === 'approved'
                                ? t('forms.val.approved')
                                : t('forms.val.active')}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )
              )}

              {activeForm.code === 'F-04' && (
                records.trips.length === 0 ? (
                  renderEmptyState()
                ) : (
                  <table className="w-full text-start text-xs">
                    <thead className="text-slate-400 print:text-slate-700 border-b border-slate-800 print:border-slate-300">
                      <tr>
                        <th className="py-2 pe-4 font-medium text-start">{t('forms.col.jobRef')}</th>
                        <th className="py-2 pe-4 font-medium text-start">{t('forms.col.plateNo')}</th>
                        <th className="py-2 pe-4 font-medium text-start">{t('forms.col.driver')}</th>
                        <th className="py-2 pe-4 font-medium text-start">{t('forms.col.f04Passed')}</th>
                        <th className="py-2 font-medium text-start">{t('forms.col.checkedAt')}</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-800/80 print:divide-slate-200">
                      {records.trips.map((tr) => (
                        <tr key={String(tr.id)}>
                          <td className="py-2.5 pe-4 font-mono">{String(tr.subJobRef ?? tr.id)}</td>
                          <td className="py-2.5 pe-4 font-mono">{String(tr.plateNo ?? tr.tankerId ?? '—')}</td>
                          <td className="py-2.5 pe-4">{String(tr.driverName ?? '—')}</td>
                          <td className="py-2.5 pe-4">
                            {tr.f04Ok ? (
                              <span className="text-emerald-300 print:text-emerald-700 font-medium">{t('forms.val.pass')}</span>
                            ) : (
                              <span className="text-amber-300 print:text-amber-700">{t('forms.val.pending')}</span>
                            )}
                          </td>
                          <td className="py-2.5 font-mono text-slate-400 dir-ltr">
                            {tr.f04CheckedAt ? String(tr.f04CheckedAt).slice(0, 16).replace('T', ' ') : '—'}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )
              )}

              {activeForm.code === 'F-05' && (
                records.trips.length === 0 ? (
                  renderEmptyState()
                ) : (
                  <table className="w-full text-start text-xs">
                    <thead className="text-slate-400 print:text-slate-700 border-b border-slate-800 print:border-slate-300">
                      <tr>
                        <th className="py-2 pe-4 font-medium text-start">{t('forms.col.jobRef')}</th>
                        <th className="py-2 pe-4 font-medium text-start">{t('forms.col.sourceCode')}</th>
                        <th className="py-2 pe-4 font-medium text-start">{t('forms.col.loadedL')}</th>
                        <th className="py-2 pe-4 font-medium text-start">{t('forms.col.methodDose')}</th>
                        <th className="py-2 pe-4 font-medium text-start">{t('forms.col.contact')}</th>
                        <th className="py-2 pe-4 font-medium text-start">{t('forms.col.frcTurb')}</th>
                        <th className="py-2 font-medium text-start">{t('forms.col.seals')}</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-800/80 print:divide-slate-200">
                      {records.trips.map((tr) => (
                        <tr key={String(tr.id)}>
                          <td className="py-2.5 pe-4 font-mono">{String(tr.subJobRef ?? tr.id)}</td>
                          <td className="py-2.5 pe-4 font-mono">{String(tr.sourceCode ?? '—')}</td>
                          <td className="py-2.5 pe-4 tabular-nums">
                            {tr.volumeLoadedL ? `${Number(tr.volumeLoadedL).toLocaleString()} L` : '—'}
                          </td>
                          <td className="py-2.5 pe-4">
                            {tr.chlorineDosageG ? `${tr.chlorineDosageG} g (${String(tr.chlorineMethod ?? 'Cl2')})` : '—'}
                          </td>
                          <td className="py-2.5 pe-4 tabular-nums">
                            {tr.contactTimeMinutes ? `${tr.contactTimeMinutes} min` : '—'}
                          </td>
                          <td className="py-2.5 pe-4 tabular-nums">
                            {tr.sourceFrcMgL !== undefined ? `${tr.sourceFrcMgL} mg/L` : '—'} /{' '}
                            {tr.sourceTurbidityNtu !== undefined ? `${tr.sourceTurbidityNtu} NTU` : '—'}
                          </td>
                          <td className="py-2.5 font-mono text-[11px]">
                            {String(tr.topHatchSealId ?? '—')} / {String(tr.dischargeValveSealId ?? '—')}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )
              )}

              {activeForm.code === 'F-06' && (
                records.trips.length === 0 ? (
                  renderEmptyState()
                ) : (
                  <table className="w-full text-start text-xs">
                    <thead className="text-slate-400 print:text-slate-700 border-b border-slate-800 print:border-slate-300">
                      <tr>
                        <th className="py-2 pe-4 font-medium text-start">{t('forms.col.waybillRef')}</th>
                        <th className="py-2 pe-4 font-medium text-start">{t('forms.col.beneficiaryFacility')}</th>
                        <th className="py-2 pe-4 font-medium text-start">{t('forms.col.carrier')}</th>
                        <th className="py-2 pe-4 font-medium text-start">{t('forms.col.sealsMatch')}</th>
                        <th className="py-2 pe-4 font-medium text-start">{t('forms.col.frcTurb')}</th>
                        <th className="py-2 pe-4 font-medium text-start">{t('forms.col.sensory')}</th>
                        <th className="py-2 pe-4 font-medium text-start">{t('forms.col.receivedL')}</th>
                        <th className="py-2 font-medium text-start">{t('forms.col.decision')}</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-800/80 print:divide-slate-200">
                      {records.trips.map((tr) => (
                        <tr key={String(tr.id)}>
                          <td className="py-2.5 pe-4 font-mono">
                            {String(tr.clientWaybillRef ?? tr.waybillNo ?? tr.id)}
                          </td>
                          <td className="py-2.5 pe-4">{String(tr.beneficiaryName ?? '—')}</td>
                          <td className="py-2.5 pe-4 text-slate-400 print:text-slate-700">
                            {t('forms.val.vendorFleet')}
                          </td>
                          <td className="py-2.5 pe-4">
                            {tr.sealsIntact === true
                              ? t('forms.val.intact')
                              : tr.sealsIntact === false
                                ? t('forms.val.broken')
                                : t('forms.val.pending')}
                          </td>
                          <td className="py-2.5 pe-4 tabular-nums">
                            {tr.deliveryFrcMgL !== undefined ? `${tr.deliveryFrcMgL}` : '—'} /{' '}
                            {tr.deliveryTurbidityNtu !== undefined ? `${tr.deliveryTurbidityNtu}` : '—'}
                          </td>
                          <td className="py-2.5 pe-4">
                            {tr.tasteOk === undefined
                              ? t('forms.val.pending')
                              : `${tr.tasteOk ? '✓' : '✕'} / ${tr.visualOk ? '✓' : '✕'} / ${tr.smellOk ? '✓' : '✕'}`}
                          </td>
                          <td className="py-2.5 pe-4 tabular-nums">
                            {tr.volumeReceivedL ? `${Number(tr.volumeReceivedL).toLocaleString()} L` : '—'}
                          </td>
                          <td className="py-2.5">
                            {tr.beneficiaryStatus === 'confirmed' ? t('forms.val.confirmed') : t('forms.val.pending')}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )
              )}

              {activeForm.code === 'F-07' && (
                records.trips.length === 0 ? (
                  renderEmptyState()
                ) : (
                  <table className="w-full text-start text-xs">
                    <thead className="text-slate-400 print:text-slate-700 border-b border-slate-800 print:border-slate-300">
                      <tr>
                        <th className="py-2 pe-4 font-medium text-start">{t('forms.col.waybillRef')}</th>
                        <th className="py-2 pe-4 font-medium text-start">{t('forms.col.destination')}</th>
                        <th className="py-2 pe-4 font-medium text-start">{t('forms.col.carrierPlate')}</th>
                        <th className="py-2 pe-4 font-medium text-start">{t('forms.col.departed')}</th>
                        <th className="py-2 pe-4 font-medium text-start">{t('forms.col.arrived')}</th>
                        <th className="py-2 font-medium text-start">{t('forms.col.status')}</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-800/80 print:divide-slate-200">
                      {records.trips.map((tr) => (
                        <tr key={String(tr.id)}>
                          <td className="py-2.5 pe-4 font-mono">
                            {String(tr.clientWaybillRef ?? tr.subJobRef ?? tr.waybillNo ?? tr.id)}
                          </td>
                          <td className="py-2.5 pe-4">
                            {String(tr.beneficiaryName ?? tr.dropPointCode ?? '—')}
                          </td>
                          <td className="py-2.5 pe-4 font-mono text-slate-300 print:text-slate-700">
                            {String(tr.plateNo ?? t('forms.val.vendorFleet'))}
                          </td>
                          <td className="py-2.5 pe-4 font-mono text-slate-400 dir-ltr">
                            {tr.departedAt ? String(tr.departedAt).slice(0, 16).replace('T', ' ') : '—'}
                          </td>
                          <td className="py-2.5 pe-4 font-mono text-slate-400 dir-ltr">
                            {tr.arrivedAt ? String(tr.arrivedAt).slice(0, 16).replace('T', ' ') : '—'}
                          </td>
                          <td className="py-2.5">
                            {String(tr.status ?? '') === 'delivered' ? t('forms.val.delivered') : t('forms.val.inTransit')}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )
              )}

              {activeForm.code === 'F-09' && (
                <div className="space-y-4">
                  <div className="rounded-md border border-slate-800 bg-[#0B1120] print:bg-slate-50 px-4 py-3 text-xs text-slate-300 print:text-slate-700 flex items-center gap-2 text-start">
                    <Lock className="w-4 h-4 text-amber-400 print:text-amber-700 shrink-0" aria-hidden="true" />
                    <span>{t('forms.f09GateBanner')}</span>
                  </div>
                  {records.f09Trips.length === 0 ? (
                    renderEmptyState()
                  ) : (
                    <table className="w-full text-start text-xs">
                      <thead className="text-slate-400 print:text-slate-700 border-b border-slate-800 print:border-slate-300">
                        <tr>
                          <th className="py-2 pe-4 font-medium text-start">{t('forms.col.waybillRef')}</th>
                          <th className="py-2 pe-4 font-medium text-start">{t('forms.col.beneficiaryFacility')}</th>
                          <th className="py-2 pe-4 font-medium text-start">{t('forms.col.volumeL')}</th>
                          <th className="py-2 pe-4 font-medium text-start">{t('forms.col.beneficiary')}</th>
                          <th className="py-2 pe-4 font-medium text-start">{t('forms.col.greenLight')}</th>
                          <th className="py-2 pe-4 font-medium text-start">{t('forms.col.f09Gate')}</th>
                          <th className="py-2 font-medium text-end">{t('forms.col.amountUsd')}</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-800/80 print:divide-slate-200">
                        {records.f09Trips.map((row) => (
                          <tr key={row.tripId}>
                            <td className="py-2.5 pe-4 font-mono">{row.waybillRef}</td>
                            <td className="py-2.5 pe-4">{row.beneficiaryName}</td>
                            <td className="py-2.5 pe-4 tabular-nums">{row.volumeL.toLocaleString()} L</td>
                            <td className="py-2.5 pe-4">
                              {row.beneficiaryStatus === 'confirmed' ? t('forms.val.confirmed') : t('forms.val.pending')}
                            </td>
                            <td className="py-2.5 pe-4 text-[11px]">
                              {row.greenLightStatus === 'green_lit' || row.greenLightStatus === 'invoiced' || row.greenLightStatus === 'paid'
                                ? t('forms.val.approved')
                                : t('forms.val.locked')}
                            </td>
                            <td className="py-2.5 pe-4">
                              {row.eligible ? (
                                <span className="inline-flex items-center gap-1 text-emerald-300 print:text-emerald-700 font-medium">
                                  <CheckCircle2 className="w-3.5 h-3.5" aria-hidden="true" /> {t('forms.val.ready')}
                                </span>
                              ) : (
                                <span
                                  title={row.reasons.join(' ')}
                                  className="inline-flex items-center gap-1 text-amber-300 print:text-amber-700"
                                >
                                  <AlertTriangle className="w-3.5 h-3.5" aria-hidden="true" /> {t('forms.val.blocked')}
                                </span>
                              )}
                            </td>
                            <td className="py-2.5 text-end tabular-nums">
                              {row.eligible && row.amountUsd !== undefined
                                ? `$${row.amountUsd.toFixed(2)}`
                                : '—'}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                </div>
              )}
            </>
          )}
        </div>

        {/* Official 3-Column Sign-Off & Stamp Footer (RTL-safe) */}
        <footer className="px-6 py-5 border-t border-slate-800 print:border-slate-300 bg-[#0B1120]/50 print:bg-slate-50 grid grid-cols-1 sm:grid-cols-3 gap-6 text-xs text-slate-300 print:text-slate-800">
          <div className="space-y-4 text-start">
            <div className="font-semibold text-slate-200 print:text-slate-900">
              {t('forms.sig.preparedBy')}
            </div>
            <div className="border-b border-dashed border-slate-600 print:border-slate-400 h-5" />
            <div className="text-[11px] text-slate-400 print:text-slate-600">
              {t('forms.sig.nameDate')}
            </div>
          </div>
          <div className="space-y-4 text-start">
            <div className="font-semibold text-slate-200 print:text-slate-900">
              {t('forms.sig.verifiedBy')}
            </div>
            <div className="border-b border-dashed border-slate-600 print:border-slate-400 h-5" />
            <div className="text-[11px] text-slate-400 print:text-slate-600">
              {t('forms.sig.nameDate')}
            </div>
          </div>
          <div className="space-y-4 text-start">
            <div className="font-semibold text-slate-200 print:text-slate-900">
              {t('forms.sig.approvedBy')}
            </div>
            <div className="border-b border-dashed border-slate-600 print:border-slate-400 h-5" />
            <div className="text-[11px] text-slate-400 print:text-slate-600">
              {t('forms.sig.stampDate')}
            </div>
          </div>
        </footer>
      </article>
    </div>
  );
}
