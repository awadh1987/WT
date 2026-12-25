import { FormEvent, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Check,
  Copy,
  ExternalLink,
  Link2,
  RefreshCw,
  ShieldCheck,
  ShieldOff,
} from 'lucide-react';
import { InvitePortalRole, PortalInviteLink, TenantWorkspaceData } from '../types/erp';
import { buildPortalSubdomain, listVisibleInvites } from '../utils/portalInvites';
import { resolveScopeOptionsForRole } from '../utils/userGovernance';
import { useI18n } from '../i18n/I18nContext';
import { useAsyncLock } from '../hooks/useAsyncLock';
import { useProcessingFeedback } from '../context/ProcessingFeedbackContext';

export interface CreateInviteFormPayload {
  portalRole: InvitePortalRole;
  label: string;
  inviteEmail?: string;
  emailDomain?: string;
  requireMfa?: boolean;
  clientId?: string;
  subcontractorId?: string;
  sourceId?: string;
  beneficiaryId?: number;
  ttlHours: number;
  singleUse: boolean;
  maxUses: number;
}

interface PortalInvitesManagerProps {
  workspace: TenantWorkspaceData;
  actorRole: 'vendor_admin' | 'client_portal';
  boundClientId?: string;
  invites: PortalInviteLink[];
  isWriteBlocked: boolean;
  onCreateInvite: (payload: CreateInviteFormPayload) =>
    | {
        ok: boolean;
        invite?: PortalInviteLink;
        error?: string;
      }
    | Promise<{
        ok: boolean;
        invite?: PortalInviteLink;
        error?: string;
      }>;
  onRevokeInvite: (inviteId: string) =>
    | { ok: boolean; error?: string }
    | Promise<{ ok: boolean; error?: string }>;
  onResendInvite?: (inviteId: string, ttlHours?: number) =>
    | { ok: boolean; invite?: PortalInviteLink; error?: string }
    | Promise<{ ok: boolean; invite?: PortalInviteLink; error?: string }>;
  onOpenPreviewInvite?: (invite: PortalInviteLink) => void;
}

export function PortalInvitesManager({
  workspace,
  actorRole,
  boundClientId,
  invites,
  isWriteBlocked,
  onCreateInvite,
  onRevokeInvite,
  onResendInvite,
  onOpenPreviewInvite,
}: PortalInvitesManagerProps) {
  const { t } = useI18n();
  const { runLocked } = useAsyncLock();
  const { runWithFeedback } = useProcessingFeedback();
  const isClientActor = actorRole === 'client_portal';
  const defaultRole: InvitePortalRole = isClientActor ? 'beneficiary_portal' : 'client_portal';

  const [portalRole, setPortalRole] = useState<InvitePortalRole>(defaultRole);
  const [label, setLabel] = useState('');
  const [inviteEmail, setInviteEmail] = useState('');
  const [emailDomain, setEmailDomain] = useState('');
  const [requireMfa, setRequireMfa] = useState(false);
  const [clientId, setClientId] = useState<string>(
    boundClientId ?? workspace.clients[0]?.clientId ?? '',
  );
  const [subcontractorId, setSubcontractorId] = useState<string>(
    workspace.subcontractors[0]?.subcontractorId ?? '',
  );
  const [sourceId, setSourceId] = useState<string>(workspace.waterSources?.[0]?.id ?? '');
  const [beneficiaryId, setBeneficiaryId] = useState<string>(() => {
    const match = workspace.facilities.find((f) =>
      boundClientId ? f.clientId === boundClientId : true,
    );
    return String(match?.id ?? workspace.facilities[0]?.id ?? '');
  });
  const [ttlHours, setTtlHours] = useState('72');
  const [singleUse, setSingleUse] = useState(true);
  const [maxUses, setMaxUses] = useState('5');
  const [feedback, setFeedback] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const [latestIssued, setLatestIssued] = useState<PortalInviteLink | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const effectiveRole: InvitePortalRole = isClientActor ? 'beneficiary_portal' : portalRole;
  const effectiveClientId = isClientActor ? boundClientId ?? '' : clientId;

  const clientScopeRes = useMemo(
    () => resolveScopeOptionsForRole('client_portal', workspace, boundClientId),
    [workspace, boundClientId],
  );
  const subScopeRes = useMemo(
    () => resolveScopeOptionsForRole('subcontractor_portal', workspace),
    [workspace],
  );
  const sourceScopeRes = useMemo(
    () => resolveScopeOptionsForRole('water_source_portal', workspace),
    [workspace],
  );
  const scopedFacilities = useMemo(() => {
    if (!effectiveClientId) return workspace.facilities;
    const filtered = workspace.facilities.filter((f) => f.clientId === effectiveClientId);
    return filtered.length > 0 ? filtered : workspace.facilities;
  }, [workspace.facilities, effectiveClientId]);

  useEffect(() => {
    if (!clientId && clientScopeRes.options[0]) setClientId(clientScopeRes.options[0].id);
  }, [clientId, clientScopeRes.options]);
  useEffect(() => {
    if (!subcontractorId && subScopeRes.options[0]) setSubcontractorId(subScopeRes.options[0].id);
  }, [subcontractorId, subScopeRes.options]);
  useEffect(() => {
    if (!sourceId && sourceScopeRes.options[0]) setSourceId(sourceScopeRes.options[0].id);
  }, [sourceId, sourceScopeRes.options]);
  useEffect(() => {
    if (!beneficiaryId && scopedFacilities[0]) setBeneficiaryId(String(scopedFacilities[0].id));
  }, [beneficiaryId, scopedFacilities]);

  const visibleInvites = useMemo(
    () => listVisibleInvites(invites, actorRole, boundClientId),
    [invites, actorRole, boundClientId],
  );

  const previewSubdomain = useMemo(
    () => buildPortalSubdomain(workspace.info.slug || 'workspace', effectiveRole),
    [workspace.info.slug, effectiveRole],
  );

  const missingScopeMessage = useMemo(() => {
    if (effectiveRole === 'client_portal' && clientScopeRes.options.length === 0) {
      return t('users.scopeEmpty.client');
    }
    if (effectiveRole === 'subcontractor_portal' && subScopeRes.options.length === 0) {
      return t('users.scopeEmpty.subcontractor');
    }
    if (effectiveRole === 'water_source_portal' && sourceScopeRes.options.length === 0) {
      return t('users.scopeEmpty.source');
    }
    if (effectiveRole === 'beneficiary_portal') {
      if (scopedFacilities.length === 0) return t('users.scopeEmpty.beneficiary');
      if (!isClientActor && clientScopeRes.options.length === 0) return t('users.scopeEmpty.client');
    }
    return null;
  }, [effectiveRole, clientScopeRes.options.length, subScopeRes.options.length, sourceScopeRes.options.length, scopedFacilities.length, isClientActor, t]);

  function handleRoleChange(next: InvitePortalRole) {
    setPortalRole(next);
    setFeedback(null);
    if (next === 'beneficiary_portal' && scopedFacilities[0]) {
      setBeneficiaryId(String(scopedFacilities[0].id));
    }
  }

  function handleCopy(value: string, key: string) {
    try {
      navigator.clipboard?.writeText(value);
      setCopiedId(key);
      window.setTimeout(() => setCopiedId((cur) => (cur === key ? null : cur)), 1800);
    } catch {
      setFeedback({ kind: 'ok', text: value });
    }
  }

  function buildCopyableQueryUrl(inv: PortalInviteLink): string {
    if (inv.queryInviteUrl) return inv.queryInviteUrl;
    if (inv.rawToken && typeof window !== 'undefined' && window.location?.origin) {
      return `${window.location.origin}/?invite=${encodeURIComponent(inv.rawToken)}`;
    }
    return inv.previewPath || inv.inviteUrl;
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    await runLocked('create-invite', async () => {
      setFeedback(null);
      if (isWriteBlocked) {
        setFeedback({ kind: 'err', text: t('users.feedback.writeBlocked') });
        return;
      }
      if (missingScopeMessage) {
        setFeedback({ kind: 'err', text: missingScopeMessage });
        return;
      }

      const selectedFac = scopedFacilities.find((f) => String(f.id) === beneficiaryId);
      const resolvedClientId =
        effectiveRole === 'client_portal'
          ? effectiveClientId
          : effectiveRole === 'beneficiary_portal'
            ? effectiveClientId || selectedFac?.clientId || ''
            : undefined;

      const res = await runWithFeedback(
        () =>
          Promise.resolve(
            onCreateInvite({
              portalRole: effectiveRole,
              label: label.trim() || `${t(`role.${effectiveRole}`)}`,
              inviteEmail: inviteEmail.trim() || undefined,
              emailDomain: emailDomain.trim() || undefined,
              requireMfa,
              clientId: resolvedClientId || undefined,
              subcontractorId: effectiveRole === 'subcontractor_portal' ? subcontractorId : undefined,
              sourceId: effectiveRole === 'water_source_portal' ? sourceId : undefined,
              beneficiaryId: effectiveRole === 'beneficiary_portal' ? Number(beneficiaryId) : undefined,
              ttlHours: Number(ttlHours) || 72,
              singleUse,
              maxUses: singleUse ? 1 : Number(maxUses) || 5,
            }),
          ),
        {
          label: t('feedback.creatingInvite'),
          mode: 'blocking',
          delayShowMs: 0,
        },
      );

      if (!res.ok || !res.invite) {
        setFeedback({ kind: 'err', text: res.error ?? t('feedback.error') });
        return;
      }

      setLatestIssued(res.invite);
      setLabel('');
      setInviteEmail('');
      setEmailDomain('');
      setRequireMfa(false);
      setFeedback({
        kind: 'ok',
        text: `${t(`role.${res.invite.portalRole}`)} — ${res.invite.targetHost}`,
      });
    });
  }

  function describeScope(inv: PortalInviteLink): string {
    if (inv.partyLabel) return inv.partyLabel;
    if (inv.portalRole === 'client_portal') {
      const c = workspace.clients.find((item) => item.clientId === inv.clientId);
      return c ? `${c.clientCode} · ${c.clientName}` : inv.clientId ?? '—';
    }
    if (inv.portalRole === 'subcontractor_portal') {
      const s = workspace.subcontractors.find((item) => item.subcontractorId === inv.subcontractorId);
      return s ? `${s.vendorCode} · ${s.vendorName}` : inv.subcontractorId ?? '—';
    }
    if (inv.portalRole === 'water_source_portal') {
      const src = (workspace.waterSources ?? []).find((item) => item.id === inv.sourceId);
      return src ? `${src.code} · ${src.name}` : inv.sourceId ?? '—';
    }
    const fac = workspace.facilities.find((item) => item.id === inv.beneficiaryId);
    return fac ? `${fac.name}${fac.governorate ? ` (${fac.governorate})` : ''}` : `#${inv.beneficiaryId ?? '—'}`;
  }

  function statusLabel(status: PortalInviteLink['status']): string {
    if (status === 'active') return t('invites.status.active');
    if (status === 'redeemed') return t('invites.status.redeemed');
    if (status === 'revoked') return t('invites.status.revoked');
    return t('invites.status.expired');
  }

  return (
    <div className="space-y-6">
      <section className="rounded-lg border border-slate-800 bg-[#0F172A] p-5 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-1 text-start">
            <div className="flex items-center gap-2 text-sm font-semibold text-slate-100">
              <Link2 className="w-4 h-4 text-[#1E8FBC]" aria-hidden="true" />
              <span>{t('invites.title')}</span>
            </div>
            <p className="text-xs text-slate-400">
              {t('invites.subtitle')}{' '}
              <code className="font-mono text-slate-200 dir-ltr">{previewSubdomain}</code>
            </p>
          </div>
          <span className="inline-flex items-center gap-1.5 text-[11px] font-mono text-emerald-300 bg-emerald-950/40 border border-emerald-900/60 rounded px-2.5 py-1">
            <ShieldCheck className="w-3.5 h-3.5" aria-hidden="true" />
            {t('invites.hostRoleLocked')}
          </span>
        </div>

        <form onSubmit={handleSubmit} className="grid grid-cols-1 md:grid-cols-12 gap-3 text-xs">
          {!isClientActor && (
            <div className="md:col-span-3 space-y-1 text-start">
              <label htmlFor="inv-role" className="text-slate-300 font-medium">
                {t('invites.targetPortal')}
              </label>
              <select
                id="inv-role"
                value={portalRole}
                onChange={(e) => handleRoleChange(e.target.value as InvitePortalRole)}
                className="w-full px-3 py-2 rounded-md bg-[#0B1120] border border-slate-700 text-slate-100"
              >
                <option value="client_portal">{t('role.client_portal')} (c-)</option>
                <option value="subcontractor_portal">{t('role.subcontractor_portal')} (s-)</option>
                <option value="water_source_portal">{t('role.water_source_portal')} (src-)</option>
                <option value="beneficiary_portal">{t('role.beneficiary_portal')} (b-)</option>
              </select>
            </div>
          )}

          {(effectiveRole === 'client_portal' || effectiveRole === 'beneficiary_portal') &&
            !isClientActor && (
              <div className="md:col-span-3 space-y-1 text-start">
                <label htmlFor="inv-client" className="text-slate-300 font-medium">
                  {t('invites.clientScope')}
                </label>
                <select
                  id="inv-client"
                  value={clientId}
                  onChange={(e) => setClientId(e.target.value)}
                  disabled={clientScopeRes.options.length === 0}
                  className="w-full px-3 py-2 rounded-md bg-[#0B1120] border border-slate-700 text-slate-100 disabled:opacity-50"
                >
                  {clientScopeRes.options.length === 0 ? (
                    <option value="">—</option>
                  ) : (
                    clientScopeRes.options.map((opt) => (
                      <option key={opt.id} value={opt.id}>
                        {opt.label}
                      </option>
                    ))
                  )}
                </select>
              </div>
            )}

          {!isClientActor && effectiveRole === 'subcontractor_portal' && (
            <div className="md:col-span-3 space-y-1 text-start">
              <label htmlFor="inv-sub" className="text-slate-300 font-medium">
                {t('invites.subScope')}
              </label>
              <select
                id="inv-sub"
                value={subcontractorId}
                onChange={(e) => setSubcontractorId(e.target.value)}
                disabled={subScopeRes.options.length === 0}
                className="w-full px-3 py-2 rounded-md bg-[#0B1120] border border-slate-700 text-slate-100 disabled:opacity-50"
              >
                {subScopeRes.options.length === 0 ? (
                  <option value="">—</option>
                ) : (
                  subScopeRes.options.map((opt) => (
                    <option key={opt.id} value={opt.id}>
                      {opt.label}
                    </option>
                  ))
                )}
              </select>
            </div>
          )}

          {!isClientActor && effectiveRole === 'water_source_portal' && (
            <div className="md:col-span-3 space-y-1 text-start">
              <label htmlFor="inv-src" className="text-slate-300 font-medium">
                {t('invites.sourceScope')}
              </label>
              <select
                id="inv-src"
                value={sourceId}
                onChange={(e) => setSourceId(e.target.value)}
                disabled={sourceScopeRes.options.length === 0}
                className="w-full px-3 py-2 rounded-md bg-[#0B1120] border border-slate-700 text-slate-100 disabled:opacity-50"
              >
                {sourceScopeRes.options.length === 0 ? (
                  <option value="">—</option>
                ) : (
                  sourceScopeRes.options.map((opt) => (
                    <option key={opt.id} value={opt.id}>
                      {opt.label}
                    </option>
                  ))
                )}
              </select>
            </div>
          )}

          {(isClientActor || effectiveRole === 'beneficiary_portal') && (
            <div className={isClientActor ? 'md:col-span-4 space-y-1 text-start' : 'md:col-span-3 space-y-1 text-start'}>
              <label htmlFor="inv-ben" className="text-slate-300 font-medium">
                {t('invites.beneficiaryScope')}
              </label>
              <select
                id="inv-ben"
                value={beneficiaryId}
                onChange={(e) => setBeneficiaryId(e.target.value)}
                disabled={scopedFacilities.length === 0}
                className="w-full px-3 py-2 rounded-md bg-[#0B1120] border border-slate-700 text-slate-100 disabled:opacity-50"
              >
                {scopedFacilities.length === 0 ? (
                  <option value="">—</option>
                ) : (
                  scopedFacilities.map((f) => (
                    <option key={f.id} value={f.id}>
                      {f.facilityCode ? `${f.facilityCode} — ` : ''}
                      {f.name}
                      {f.governorate || f.hubFo ? ` (${f.governorate || f.hubFo})` : ''}
                    </option>
                  ))
                )}
              </select>
            </div>
          )}

          <div className="md:col-span-3 space-y-1 text-start">
            <label htmlFor="inv-label" className="text-slate-300 font-medium">
              {t('invites.linkLabel')}
            </label>
            <input
              id="inv-label"
              type="text"
              value={label}
              onChange={(e) => setLabel(e.target.value)}
              placeholder={t('invites.linkLabelPlaceholder')}
              className="w-full px-3 py-2 rounded-md bg-[#0B1120] border border-slate-700 text-slate-100 placeholder:text-slate-500"
            />
          </div>

          <div className="md:col-span-3 space-y-1 text-start">
            <label htmlFor="inv-email" className="text-slate-300 font-medium">
              {t('invites.recipientEmail')}
            </label>
            <input
              id="inv-email"
              type="email"
              dir="ltr"
              value={inviteEmail}
              onChange={(e) => setInviteEmail(e.target.value)}
              placeholder="contact@partner.org"
              className="w-full px-3 py-2 rounded-md bg-[#0B1120] border border-slate-700 text-slate-100 placeholder:text-slate-500 text-start"
            />
          </div>

          <div className="md:col-span-3 space-y-1 text-start">
            <label htmlFor="inv-domain" className="text-slate-300 font-medium">
              {t('invites.emailDomainLabel')}
            </label>
            <input
              id="inv-domain"
              type="text"
              dir="ltr"
              value={emailDomain}
              onChange={(e) => setEmailDomain(e.target.value)}
              placeholder="partner.org"
              className="w-full px-3 py-2 rounded-md bg-[#0B1120] border border-slate-700 text-slate-100 placeholder:text-slate-500 font-mono text-start"
            />
          </div>

          <div className="md:col-span-2 flex items-end pb-1">
            <label className="inline-flex items-center gap-2 text-slate-300 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={requireMfa}
                onChange={(e) => setRequireMfa(e.target.checked)}
                className="rounded border-slate-600 bg-[#0B1120]"
              />
              <span>{t('invites.requireMfaLabel')}</span>
            </label>
          </div>

          <div className="md:col-span-2 space-y-1 text-start">
            <label htmlFor="inv-ttl" className="text-slate-300 font-medium">
              {t('invites.expiryHours')}
            </label>
            <input
              id="inv-ttl"
              type="number"
              dir="ltr"
              min={1}
              max={720}
              value={ttlHours}
              onChange={(e) => setTtlHours(e.target.value)}
              className="w-full px-3 py-2 rounded-md bg-[#0B1120] border border-slate-700 text-slate-100 tabular-nums text-start"
            />
          </div>

          <div className="md:col-span-2 flex items-end pb-1">
            <label className="inline-flex items-center gap-2 text-slate-300 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={singleUse}
                onChange={(e) => setSingleUse(e.target.checked)}
                className="rounded border-slate-600 bg-[#0B1120]"
              />
              <span>{t('invites.singleUse')}</span>
            </label>
          </div>

          {!singleUse && (
            <div className="md:col-span-2 space-y-1 text-start">
              <label htmlFor="inv-max" className="text-slate-300 font-medium">
                {t('invites.maxUses')}
              </label>
              <input
                id="inv-max"
                type="number"
                dir="ltr"
                min={2}
                max={50}
                value={maxUses}
                onChange={(e) => setMaxUses(e.target.value)}
                className="w-full px-3 py-2 rounded-md bg-[#0B1120] border border-slate-700 text-slate-100 tabular-nums text-start"
              />
            </div>
          )}

          <div className="md:col-span-3 flex items-end">
            <button
              type="submit"
              disabled={isWriteBlocked || Boolean(missingScopeMessage)}
              className="w-full px-4 py-2 rounded-md text-xs font-medium text-white transition-colors disabled:opacity-50"
              style={{ backgroundColor: 'var(--brand-primary)' }}
            >
              {t('invites.generateBtn')}
            </button>
          </div>
        </form>

        {missingScopeMessage ? (
          <div
            role="status"
            className="rounded-md border border-amber-800/70 bg-amber-950/40 px-3 py-2 text-xs text-amber-200 flex items-start gap-2 text-start"
          >
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
            <span>{missingScopeMessage}</span>
          </div>
        ) : (
          <p className="text-[11px] text-slate-400 text-start">
            {t(`invites.desc.${effectiveRole}`)}
          </p>
        )}

        {feedback && (
          <p
            role={feedback.kind === 'err' ? 'alert' : 'status'}
            className={`text-xs rounded-md px-3 py-2 border text-start ${
              feedback.kind === 'ok'
                ? 'bg-emerald-950/40 border-emerald-900/60 text-emerald-300'
                : 'bg-red-950/40 border-red-900/60 text-red-300'
            }`}
          >
            {feedback.text}
          </p>
        )}

        {latestIssued && (
          <div className="rounded-md border border-slate-700 bg-[#0B1120] p-4 space-y-2.5 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-semibold text-slate-100">
                {t('invites.newlyIssuedTitle')} — {latestIssued.label}
              </span>
              <span className="font-mono text-[11px] text-amber-300 dir-ltr">
                {t('invites.expiresAtUtc', {
                  ts: (latestIssued.expiresAt || '').slice(0, 16).replace('T', ' '),
                })}
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <code className="flex-1 min-w-[220px] px-2.5 py-1.5 rounded bg-slate-900 border border-slate-800 text-[11px] text-emerald-300 truncate dir-ltr text-start">
                {buildCopyableQueryUrl(latestIssued)}
              </code>
              <button
                type="button"
                onClick={() => handleCopy(buildCopyableQueryUrl(latestIssued), `qry-${latestIssued.id}`)}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded border border-emerald-700/70 hover:bg-emerald-950/50 text-emerald-200 whitespace-nowrap"
              >
                {copiedId === `qry-${latestIssued.id}` ? (
                  <Check className="w-3.5 h-3.5 text-emerald-400" aria-hidden="true" />
                ) : (
                  <Copy className="w-3.5 h-3.5" aria-hidden="true" />
                )}
                {copiedId === `qry-${latestIssued.id}` ? t('invites.copied') : t('invites.copyQueryUrl')}
              </button>
            </div>
            {latestIssued.inviteUrl && (
              <div className="flex flex-wrap items-center gap-2">
                <code className="flex-1 min-w-[220px] px-2.5 py-1.5 rounded bg-slate-900 border border-slate-800 text-[11px] text-sky-300 truncate dir-ltr text-start">
                  {latestIssued.inviteUrl}
                </code>
                <button
                  type="button"
                  onClick={() => handleCopy(latestIssued.inviteUrl, `prod-${latestIssued.id}`)}
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded border border-slate-700 hover:bg-slate-800 text-slate-200 whitespace-nowrap"
                >
                  {copiedId === `prod-${latestIssued.id}` ? (
                    <Check className="w-3.5 h-3.5 text-emerald-400" aria-hidden="true" />
                  ) : (
                    <Copy className="w-3.5 h-3.5" aria-hidden="true" />
                  )}
                  {copiedId === `prod-${latestIssued.id}`
                    ? t('invites.copied')
                    : t('invites.copySubdomainUrl')}
                </button>
                {onOpenPreviewInvite && latestIssued.status === 'active' && (
                  <button
                    type="button"
                    onClick={() => onOpenPreviewInvite(latestIssued)}
                    className="inline-flex items-center gap-1 px-3 py-1.5 rounded text-white font-medium whitespace-nowrap"
                    style={{ backgroundColor: 'var(--brand-primary)' }}
                  >
                    <ExternalLink className="w-3.5 h-3.5" aria-hidden="true" />
                    {t('invites.openPortal')}
                  </button>
                )}
              </div>
            )}
          </div>
        )}
      </section>

      <section className="rounded-lg border border-slate-800 bg-[#0F172A] overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-800 flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-semibold text-slate-100">
            {t('invites.activeList')} ({visibleInvites.length})
          </h3>
          <span className="text-[11px] text-slate-400">{t('invites.auditNote')}</span>
        </div>

        {visibleInvites.length === 0 ? (
          <div className="p-6 text-xs text-slate-400 text-start">{t('invites.emptyList')}</div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-start text-xs">
              <thead className="bg-slate-900/70 text-slate-400 border-b border-slate-800">
                <tr>
                  <th className="py-2.5 px-4 font-medium text-start">{t('invites.col.label')}</th>
                  <th className="py-2.5 px-4 font-medium text-start">{t('invites.col.portalHost')}</th>
                  <th className="py-2.5 px-4 font-medium text-start">{t('invites.col.entity')}</th>
                  <th className="py-2.5 px-4 font-medium text-start">{t('invites.col.uses')}</th>
                  <th className="py-2.5 px-4 font-medium text-start">{t('invites.col.expires')}</th>
                  <th className="py-2.5 px-4 font-medium text-start">{t('invites.col.status')}</th>
                  <th className="py-2.5 px-4 font-medium text-end">{t('invites.col.actions')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/80">
                {visibleInvites.map((inv) => (
                  <tr key={inv.id} className="hover:bg-slate-800/30">
                    <td className="py-2.5 px-4">
                      <div className="font-medium text-slate-100">{inv.label}</div>
                      {inv.inviteEmail && (
                        <div className="text-[11px] text-slate-400 dir-ltr text-start">
                          {inv.inviteEmail}
                        </div>
                      )}
                      <div className="flex flex-wrap items-center gap-1.5 mt-0.5">
                        {inv.emailDomain && (
                          <span className="px-1.5 py-0.5 rounded bg-slate-800 text-[10px] font-mono text-sky-300 dir-ltr">
                            @{inv.emailDomain}
                          </span>
                        )}
                        {inv.requireMfa && (
                          <span className="px-1.5 py-0.5 rounded bg-amber-950/60 border border-amber-800/60 text-[10px] text-amber-300">
                            {t('users.badge.mfaRequired')}
                          </span>
                        )}
                        {(inv.resendCount ?? 0) > 0 && (
                          <span className="px-1.5 py-0.5 rounded bg-slate-800 text-[10px] text-slate-300">
                            {t('invites.resentBadge', { count: String(inv.resendCount) })}
                          </span>
                        )}
                      </div>
                    </td>
                    <td className="py-2.5 px-4 whitespace-nowrap">
                      <div className="text-slate-200">{t(`role.${inv.portalRole}`)}</div>
                      <div className="font-mono text-[11px] text-sky-400 dir-ltr text-start">
                        {inv.targetHost}
                      </div>
                    </td>
                    <td className="py-2.5 px-4 text-slate-300">{describeScope(inv)}</td>
                    <td className="py-2.5 px-4 font-mono tabular-nums text-slate-200 whitespace-nowrap dir-ltr">
                      {inv.useCount}/{inv.maxUses}
                    </td>
                    <td className="py-2.5 px-4 font-mono text-[11px] text-slate-400 whitespace-nowrap dir-ltr">
                      {(inv.expiresAt || '').slice(0, 16).replace('T', ' ')}
                    </td>
                    <td className="py-2.5 px-4 whitespace-nowrap">
                      <span
                        className={`px-2 py-0.5 rounded text-[10px] border ${
                          inv.status === 'active'
                            ? 'bg-emerald-950/60 text-emerald-300 border-emerald-800/70'
                            : inv.status === 'redeemed'
                              ? 'bg-sky-950/60 text-sky-300 border-sky-800/70'
                              : 'bg-red-950/60 text-red-300 border-red-800/70'
                        }`}
                      >
                        {statusLabel(inv.status)}
                      </span>
                    </td>
                    <td className="py-2.5 px-4 text-end whitespace-nowrap">
                      <div className="inline-flex items-center gap-1.5">
                        {inv.status === 'active' && inv.rawToken && (
                          <button
                            type="button"
                            onClick={() => handleCopy(buildCopyableQueryUrl(inv), `row-${inv.id}`)}
                            className="inline-flex items-center gap-1 px-2 py-1 rounded border border-emerald-700/80 text-emerald-200 hover:bg-emerald-950/50 text-[10px]"
                          >
                            {copiedId === `row-${inv.id}` ? (
                              <Check className="w-3 h-3" aria-hidden="true" />
                            ) : (
                              <Copy className="w-3 h-3" aria-hidden="true" />
                            )}
                            {copiedId === `row-${inv.id}` ? t('invites.copied') : t('invites.copy')}
                          </button>
                        )}
                        {(inv.status === 'active' || inv.status === 'expired') && onResendInvite && (
                          <button
                            type="button"
                            disabled={isWriteBlocked}
                            onClick={() => {
                              void runLocked(`resend-invite:${inv.id}`, async () => {
                                const res = await Promise.resolve(
                                  onResendInvite(inv.id, Number(ttlHours) || 72),
                                );
                                if (res.ok && res.invite) {
                                  setLatestIssued(res.invite);
                                  setFeedback({
                                    kind: 'ok',
                                    text: `${t('invites.resend')} — ${inv.label}`,
                                  });
                                } else {
                                  setFeedback({
                                    kind: 'err',
                                    text: res.error ?? t('feedback.error'),
                                  });
                                }
                              });
                            }}
                            className="inline-flex items-center gap-1 px-2 py-1 rounded border border-amber-700/80 text-amber-200 hover:bg-amber-950/50 text-[10px]"
                          >
                            <RefreshCw className="w-3 h-3" aria-hidden="true" />
                            {t('invites.resend')}
                          </button>
                        )}
                        {inv.status === 'active' && (
                          <button
                            type="button"
                            disabled={isWriteBlocked}
                            onClick={() => {
                              void runLocked(`revoke-invite:${inv.id}`, async () => {
                                const res = await Promise.resolve(onRevokeInvite(inv.id));
                                setFeedback(
                                  res.ok
                                    ? { kind: 'ok', text: `${t('invites.revoke')} — ${inv.label}` }
                                    : { kind: 'err', text: res.error ?? t('feedback.error') },
                                );
                              });
                            }}
                            className="inline-flex items-center gap-1 px-2 py-1 rounded border border-red-800/80 text-red-200 hover:bg-red-950/50 text-[10px]"
                          >
                            <ShieldOff className="w-3 h-3" aria-hidden="true" />
                            {t('invites.revoke')}
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
