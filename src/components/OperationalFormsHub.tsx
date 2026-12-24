import { useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  FileText,
  Lock,
  Printer,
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

interface OperationalFormsHubProps {
  workspace: TenantWorkspaceData;
  scope: FormScopeContext;
  onLogExport?: (formCode: OperationalFormCode) => void;
}

function downloadJson(filename: string, data: unknown) {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

export function OperationalFormsHub({
  workspace,
  scope,
  onLogExport,
}: OperationalFormsHubProps) {
  const { t } = useI18n();
  const allowedForms = useMemo(() => getAllowedFormsForRole(scope.role), [scope.role]);
  const [selectedCode, setSelectedCode] = useState<OperationalFormCode>(
    allowedForms[0]?.code ?? 'F-06',
  );

  const activeForm =
    allowedForms.find((f) => f.code === selectedCode) ?? allowedForms[0];

  const records = useMemo(
    () => buildScopedFormRecords(workspace, scope),
    [workspace, scope],
  );

  if (!activeForm) {
    return (
      <div className="rounded-lg border border-slate-800 bg-[#0F172A] p-8 text-center text-sm text-slate-400">
        No operational forms are authorized for this portal role.
      </div>
    );
  }

  function handleExportJson() {
    let payload: unknown = {};
    if (activeForm.code === 'F-01' || activeForm.code === 'F-04') payload = records.tankers;
    else if (activeForm.code === 'F-02') payload = { sources: records.sources, qualityTests: records.qualityTests };
    else if (activeForm.code === 'F-03' || activeForm.code === 'F-08') payload = records.plans;
    else if (activeForm.code === 'F-09') payload = records.f09Trips.filter((t) => t.eligible);
    else payload = records.trips;

    downloadJson(
      `${workspace.info.slug ?? 'tenant'}_${activeForm.code}_${scope.role}.json`,
      {
        form: activeForm.code,
        title: activeForm.title,
        roleScope: scope.role,
        generatedAt: new Date().toISOString(),
        records: payload,
      },
    );
    onLogExport?.(activeForm.code);
  }

  return (
    <div className="space-y-5">
      {/* Header & Print / Export Controls */}
      <div className="flex flex-wrap items-start justify-between gap-4 print:hidden">
        <div className="text-start">
          <div className="text-xs font-mono text-slate-400 dir-ltr">
            F-01 – F-09 · {scope.role}
          </div>
          <h2 className="text-2xl font-semibold text-slate-50">{t('forms.title')}</h2>
          <p className="text-xs text-slate-400">{t('forms.subtitle')}</p>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={handleExportJson}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-200 border border-slate-700 hover:bg-slate-800 rounded-md"
          >
            <Download className="w-3.5 h-3.5" aria-hidden="true" />
            {t('common.export')} JSON
          </button>
          <button
            type="button"
            onClick={() => {
              onLogExport?.(activeForm.code);
              window.print();
            }}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white rounded-md"
            style={{ backgroundColor: 'var(--brand-primary)' }}
          >
            <Printer className="w-3.5 h-3.5" aria-hidden="true" />
            Print / Save PDF
          </button>
        </div>
      </div>

      {/* Form Selector Strip */}
      <div className="flex flex-wrap gap-1.5 print:hidden" role="tablist" aria-label="Operational forms">
        {allowedForms.map((form) => {
          const active = activeForm.code === form.code;
          return (
            <button
              key={form.code}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => setSelectedCode(form.code)}
              className={`px-3 py-1.5 rounded-md text-xs font-medium whitespace-nowrap transition-colors border ${
                active
                  ? 'text-white border-transparent'
                  : 'bg-[#0F172A] text-slate-300 border-slate-800 hover:border-slate-600'
              }`}
              style={active ? { backgroundColor: 'var(--brand-primary)' } : undefined}
            >
              <span className="font-mono mr-1.5">{form.code}</span>
              {form.shortTitle}
            </button>
          );
        })}
      </div>

      {/* Printable Form Document Sheet */}
      <article className="rounded-xl border border-slate-700 bg-[#0F172A] print:bg-white print:text-black print:border-slate-300 overflow-hidden">
        {/* Form Document Header */}
        <header className="px-6 py-5 border-b border-slate-800 print:border-slate-300 flex flex-wrap items-start justify-between gap-4">
          <div className="space-y-1">
            <div className="flex items-center gap-2 text-xs font-mono text-sky-400 print:text-slate-700">
              <FileText className="w-4 h-4" aria-hidden="true" />
              <span>{activeForm.code}</span>
              <span aria-hidden="true">·</span>
              <span>{workspace.branding.displayName}</span>
            </div>
            <h3 className="text-xl font-semibold text-slate-50 print:text-black">
              {activeForm.title}
            </h3>
            <p className="text-xs text-slate-400 print:text-slate-600">{activeForm.description}</p>
          </div>
          <div className="text-right text-[11px] font-mono text-slate-400 print:text-slate-600 space-y-1">
            <div>Subdomain: {workspace.info.subdomain}</div>
            <div>Role: {scope.role}</div>
            <div>Date: {new Date().toISOString().slice(0, 10)}</div>
          </div>
        </header>

        {/* Firewall Notice */}
        <div className="px-6 py-2.5 bg-slate-900/60 print:bg-slate-100 border-b border-slate-800 print:border-slate-300 flex items-center gap-2 text-[11px] text-slate-300 print:text-slate-700">
          <ShieldCheck className="w-3.5 h-3.5 text-emerald-400 print:text-emerald-700 shrink-0" aria-hidden="true" />
          <span>{activeForm.redactionNote}</span>
        </div>

        {/* Form Body by Code */}
        <div className="p-6 overflow-x-auto">
          {activeForm.code === 'F-01' && (
            <table className="w-full text-left text-xs">
              <thead className="text-slate-400 border-b border-slate-800">
                <tr>
                  <th className="py-2 pr-4 font-medium">Plate No</th>
                  <th className="py-2 pr-4 font-medium">Code</th>
                  <th className="py-2 pr-4 font-medium">Capacity</th>
                  <th className="py-2 pr-4 font-medium">Tank Lining</th>
                  <th className="py-2 pr-4 font-medium">Backup</th>
                  <th className="py-2 pr-4 font-medium">F-01 Status</th>
                  <th className="py-2 pr-4 font-medium">F-01 Due</th>
                  <th className="py-2 font-medium">Isolation</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/80">
                {records.tankers.map((t) => (
                  <tr key={t.id}>
                    <td className="py-2.5 pr-4 font-mono text-slate-100">{t.plateNo}</td>
                    <td className="py-2.5 pr-4 font-mono text-slate-400">{t.internalCode ?? '—'}</td>
                    <td className="py-2.5 pr-4 tabular-nums">{t.capacityM3} m³</td>
                    <td className="py-2.5 pr-4">{t.tankMaterial ?? 'Standard'}</td>
                    <td className="py-2.5 pr-4">{t.isBackupFleet ? 'Backup' : 'Primary'}</td>
                    <td className="py-2.5 pr-4 uppercase font-medium">
                      <span
                        className={
                          t.quarterlyF01Status === 'pass' ? 'text-emerald-300' : 'text-red-300'
                        }
                      >
                        {t.quarterlyF01Status}
                      </span>
                    </td>
                    <td className="py-2.5 pr-4 font-mono">{t.quarterlyF01Due ?? '—'}</td>
                    <td className="py-2.5">{t.active ? 'Cleared' : 'ISOLATED'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}

          {activeForm.code === 'F-02' && (
            <div className="space-y-6">
              <table className="w-full text-left text-xs">
                <thead className="text-slate-400 border-b border-slate-800">
                  <tr>
                    <th className="py-2 pr-4 font-medium">Source Code</th>
                    {scope.role !== 'client_portal' && (
                      <th className="py-2 pr-4 font-medium">Source Name</th>
                    )}
                    <th className="py-2 pr-4 font-medium">Governorate</th>
                    {scope.role !== 'client_portal' && (
                      <th className="py-2 pr-4 font-medium">Authority Permit</th>
                    )}
                    <th className="py-2 pr-4 font-medium">Daily Cap</th>
                    {scope.role === 'vendor_admin' && (
                      <th className="py-2 pr-4 font-medium">Owner / Cost</th>
                    )}
                    <th className="py-2 font-medium">Approval</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/80">
                  {records.sources.map((s) => (
                    <tr key={s.id}>
                      <td className="py-2.5 pr-4 font-mono text-slate-100">{s.code}</td>
                      {scope.role !== 'client_portal' && (
                        <td className="py-2.5 pr-4 text-slate-200">{s.name}</td>
                      )}
                      <td className="py-2.5 pr-4">{s.governorate}</td>
                      {scope.role !== 'client_portal' && (
                        <td className="py-2.5 pr-4 font-mono text-slate-300">
                          {s.authorityApprovalNo ?? 'Pending'}
                        </td>
                      )}
                      <td className="py-2.5 pr-4 tabular-nums">{s.dailyCapacityM3} m³/d</td>
                      {scope.role === 'vendor_admin' && (
                        <td className="py-2.5 pr-4 text-slate-300">
                          {s.ownerName} (${Number(s.costPerM3Usd ?? 0).toFixed(2)}/m³)
                        </td>
                      )}
                      <td className="py-2.5 uppercase font-medium">
                        {(s.approvalStatus ?? 'pending_test').replace(/_/g, ' ')}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {(activeForm.code === 'F-03' || activeForm.code === 'F-08') && (
            <table className="w-full text-left text-xs">
              <thead className="text-slate-400 border-b border-slate-800">
                <tr>
                  <th className="py-2 pr-4 font-medium">Month</th>
                  <th className="py-2 pr-4 font-medium">Beneficiary Facility</th>
                  <th className="py-2 pr-4 font-medium">Approved Source</th>
                  <th className="py-2 pr-4 font-medium">Target (L)</th>
                  <th className="py-2 pr-4 font-medium">Confirmed (L)</th>
                  <th className="py-2 pr-4 font-medium">Achievement</th>
                  <th className="py-2 font-medium">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/80">
                {records.plans.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="py-6 text-center text-slate-500">
                      No monthly plans scoped to this role.
                    </td>
                  </tr>
                ) : (
                  records.plans.map((p) => (
                    <tr key={p.id}>
                      <td className="py-2.5 pr-4 font-mono">{p.monthYyyyMm}</td>
                      <td className="py-2.5 pr-4 text-slate-100">{p.beneficiaryName}</td>
                      <td className="py-2.5 pr-4 font-mono">{p.sourceCode}</td>
                      <td className="py-2.5 pr-4 tabular-nums">{p.targetLiters.toLocaleString()} L</td>
                      <td className="py-2.5 pr-4 tabular-nums">{p.deliveredLiters.toLocaleString()} L</td>
                      <td className="py-2.5 pr-4 tabular-nums font-semibold text-sky-300">
                        {p.achievementPct}%
                      </td>
                      <td className="py-2.5 capitalize">{p.status.replace(/_/g, ' ')}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          )}

          {activeForm.code === 'F-04' && (
            <table className="w-full text-left text-xs">
              <thead className="text-slate-400 border-b border-slate-800">
                <tr>
                  <th className="py-2 pr-4 font-medium">Job Ref</th>
                  <th className="py-2 pr-4 font-medium">Tanker Plate</th>
                  <th className="py-2 pr-4 font-medium">Driver</th>
                  <th className="py-2 pr-4 font-medium">F-04 Passed</th>
                  <th className="py-2 font-medium">Checked At</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/80">
                {records.trips.map((t) => (
                  <tr key={String(t.id)}>
                    <td className="py-2.5 pr-4 font-mono">{String(t.subJobRef ?? t.id)}</td>
                    <td className="py-2.5 pr-4 font-mono">{String(t.plateNo ?? t.tankerId ?? '—')}</td>
                    <td className="py-2.5 pr-4">{String(t.driverName ?? '—')}</td>
                    <td className="py-2.5 pr-4">
                      {t.f04Ok ? (
                        <span className="text-emerald-300">PASS</span>
                      ) : (
                        <span className="text-red-300">PENDING / FAIL</span>
                      )}
                    </td>
                    <td className="py-2.5 font-mono text-slate-400">
                      {t.f04CheckedAt ? String(t.f04CheckedAt).slice(0, 16).replace('T', ' ') : '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}

          {activeForm.code === 'F-05' && (
            <table className="w-full text-left text-xs">
              <thead className="text-slate-400 border-b border-slate-800">
                <tr>
                  <th className="py-2 pr-4 font-medium">Job Ref</th>
                  <th className="py-2 pr-4 font-medium">Source</th>
                  <th className="py-2 pr-4 font-medium">Loaded (L)</th>
                  <th className="py-2 pr-4 font-medium">Method / Dose</th>
                  <th className="py-2 pr-4 font-medium">Contact</th>
                  <th className="py-2 pr-4 font-medium">Source FRC / Turb.</th>
                  <th className="py-2 font-medium">Hatch / Valve Seals</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/80">
                {records.trips.map((t) => (
                  <tr key={String(t.id)}>
                    <td className="py-2.5 pr-4 font-mono">{String(t.subJobRef ?? t.id)}</td>
                    <td className="py-2.5 pr-4 font-mono">{String(t.sourceCode ?? '—')}</td>
                    <td className="py-2.5 pr-4 tabular-nums">
                      {t.volumeLoadedL ? `${Number(t.volumeLoadedL).toLocaleString()} L` : '—'}
                    </td>
                    <td className="py-2.5 pr-4">
                      {t.chlorineDosageG ? `${t.chlorineDosageG} g (${String(t.chlorineMethod ?? 'Cl2')})` : '—'}
                    </td>
                    <td className="py-2.5 pr-4 tabular-nums">
                      {t.contactTimeMinutes ? `${t.contactTimeMinutes} min` : '—'}
                    </td>
                    <td className="py-2.5 pr-4 tabular-nums">
                      {t.sourceFrcMgL !== undefined ? `${t.sourceFrcMgL} mg/L` : '—'} /{' '}
                      {t.sourceTurbidityNtu !== undefined ? `${t.sourceTurbidityNtu} NTU` : '—'}
                    </td>
                    <td className="py-2.5 font-mono text-[11px]">
                      {String(t.topHatchSealId ?? '—')} / {String(t.dischargeValveSealId ?? '—')}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}

          {activeForm.code === 'F-06' && (
            <table className="w-full text-left text-xs">
              <thead className="text-slate-400 border-b border-slate-800">
                <tr>
                  <th className="py-2 pr-4 font-medium">Waybill Ref</th>
                  <th className="py-2 pr-4 font-medium">Facility</th>
                  <th className="py-2 pr-4 font-medium">Carrier</th>
                  <th className="py-2 pr-4 font-medium">Seals Match</th>
                  <th className="py-2 pr-4 font-medium">FRC / Turb.</th>
                  <th className="py-2 pr-4 font-medium">Sensory (T/V/S)</th>
                  <th className="py-2 pr-4 font-medium">Received (L)</th>
                  <th className="py-2 font-medium">Decision</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/80">
                {records.trips.map((t) => (
                  <tr key={String(t.id)}>
                    <td className="py-2.5 pr-4 font-mono">
                      {String(t.clientWaybillRef ?? t.waybillNo ?? t.id)}
                    </td>
                    <td className="py-2.5 pr-4">{String(t.beneficiaryName ?? '—')}</td>
                    <td className="py-2.5 pr-4 text-slate-400">
                      {String(t.carrierLabel ?? 'Vendor Fleet')}
                    </td>
                    <td className="py-2.5 pr-4">
                      {t.sealsIntact === true ? 'Intact' : t.sealsIntact === false ? 'BROKEN' : 'Pending'}
                    </td>
                    <td className="py-2.5 pr-4 tabular-nums">
                      {t.deliveryFrcMgL !== undefined ? `${t.deliveryFrcMgL}` : '—'} /{' '}
                      {t.deliveryTurbidityNtu !== undefined ? `${t.deliveryTurbidityNtu}` : '—'}
                    </td>
                    <td className="py-2.5 pr-4">
                      {t.tasteOk === undefined
                        ? 'Pending'
                        : `${t.tasteOk ? 'OK' : 'X'} / ${t.visualOk ? 'OK' : 'X'} / ${t.smellOk ? 'OK' : 'X'}`}
                    </td>
                    <td className="py-2.5 pr-4 tabular-nums">
                      {t.volumeReceivedL ? `${Number(t.volumeReceivedL).toLocaleString()} L` : '—'}
                    </td>
                    <td className="py-2.5 capitalize">{String(t.beneficiaryStatus ?? 'pending')}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}

          {activeForm.code === 'F-07' && (
            <table className="w-full text-left text-xs">
              <thead className="text-slate-400 border-b border-slate-800">
                <tr>
                  <th className="py-2 pr-4 font-medium">Reference</th>
                  <th className="py-2 pr-4 font-medium">Destination</th>
                  <th className="py-2 pr-4 font-medium">Carrier / Plate</th>
                  <th className="py-2 pr-4 font-medium">Departed</th>
                  <th className="py-2 pr-4 font-medium">Arrived</th>
                  <th className="py-2 font-medium">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/80">
                {records.trips.map((t) => (
                  <tr key={String(t.id)}>
                    <td className="py-2.5 pr-4 font-mono">
                      {String(t.clientWaybillRef ?? t.subJobRef ?? t.waybillNo ?? t.id)}
                    </td>
                    <td className="py-2.5 pr-4">
                      {String(t.beneficiaryName ?? t.dropPointCode ?? '—')}
                    </td>
                    <td className="py-2.5 pr-4 font-mono text-slate-300">
                      {String(t.carrierLabel ?? t.plateNo ?? 'Vendor Fleet')}
                    </td>
                    <td className="py-2.5 pr-4 font-mono text-slate-400">
                      {t.departedAt ? String(t.departedAt).slice(0, 16).replace('T', ' ') : '—'}
                    </td>
                    <td className="py-2.5 pr-4 font-mono text-slate-400">
                      {t.arrivedAt ? String(t.arrivedAt).slice(0, 16).replace('T', ' ') : '—'}
                    </td>
                    <td className="py-2.5">{String(t.status ?? '').replace(/_/g, ' ')}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}

          {activeForm.code === 'F-09' && (
            <div className="space-y-4">
              <div className="rounded-md border border-slate-800 bg-[#0B1120] print:bg-slate-50 px-4 py-3 text-xs text-slate-300 print:text-slate-700 flex items-center gap-2">
                <Lock className="w-4 h-4 text-amber-400 shrink-0" aria-hidden="true" />
                <span>
                  F-09 Official Service Invoice issuance is strictly locked until BOTH Beneficiary receipt is{' '}
                  <strong>confirmed</strong> AND Client Invoice Green Light is <strong>green_lit / invoiced / paid</strong>.
                </span>
              </div>

              <table className="w-full text-left text-xs">
                <thead className="text-slate-400 border-b border-slate-800">
                  <tr>
                    <th className="py-2 pr-4 font-medium">Waybill Ref</th>
                    <th className="py-2 pr-4 font-medium">Beneficiary Facility</th>
                    <th className="py-2 pr-4 font-medium">Volume (L)</th>
                    <th className="py-2 pr-4 font-medium">Beneficiary</th>
                    <th className="py-2 pr-4 font-medium">Green Light</th>
                    <th className="py-2 pr-4 font-medium">F-09 Gate</th>
                    <th className="py-2 font-medium text-right">Amount (USD)</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/80">
                  {records.f09Trips.map((row) => (
                    <tr key={row.tripId}>
                      <td className="py-2.5 pr-4 font-mono">{row.waybillRef}</td>
                      <td className="py-2.5 pr-4">{row.beneficiaryName}</td>
                      <td className="py-2.5 pr-4 tabular-nums">{row.volumeL.toLocaleString()} L</td>
                      <td className="py-2.5 pr-4 capitalize">{row.beneficiaryStatus}</td>
                      <td className="py-2.5 pr-4 uppercase text-[11px]">{row.greenLightStatus}</td>
                      <td className="py-2.5 pr-4">
                        {row.eligible ? (
                          <span className="inline-flex items-center gap-1 text-emerald-300 font-medium">
                            <CheckCircle2 className="w-3.5 h-3.5" aria-hidden="true" /> Ready
                          </span>
                        ) : (
                          <span
                            title={row.reasons.join(' ')}
                            className="inline-flex items-center gap-1 text-amber-300"
                          >
                            <AlertTriangle className="w-3.5 h-3.5" aria-hidden="true" /> Blocked
                          </span>
                        )}
                      </td>
                      <td className="py-2.5 text-right tabular-nums">
                        {row.eligible && row.amountUsd !== undefined
                          ? `$${row.amountUsd.toFixed(2)}`
                          : '—'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {/* Printable Sign-off Footer */}
        <footer className="px-6 py-4 border-t border-slate-800 print:border-slate-300 grid grid-cols-1 sm:grid-cols-3 gap-4 text-[11px] text-slate-400 print:text-slate-600">
          <div>Prepared By: ______________________</div>
          <div>Verified By: ______________________</div>
          <div>Signature &amp; Date: ______________________</div>
        </footer>
      </article>
    </div>
  );
}
