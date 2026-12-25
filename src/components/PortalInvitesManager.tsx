import { FormEvent, useMemo, useState } from 'react';
import { Check, Copy, ExternalLink, Link2, RefreshCw, ShieldOff, ShieldCheck } from 'lucide-react';
import { InvitePortalRole, PortalInviteLink, TenantWorkspaceData } from '../types/erp';
import { buildPortalSubdomain, listVisibleInvites } from '../utils/portalInvites';
import { useI18n } from '../i18n/I18nContext';
import { useAsyncLock } from '../hooks/useAsyncLock';
import { useProcessingFeedback } from '../context/ProcessingFeedbackContext';

const INVITE_ROLE_META: Record<
  InvitePortalRole,
  { label: string; prefix: string; description: string }
> = {
  client_portal: {
    label: 'Client Portal',
    prefix: 'c-',
    description: 'Scoped to one client organization, its contracts, lab approvals, and green-light queue.',
  },
  subcontractor_portal: {
    label: 'Subcontractor Portal',
    prefix: 's-',
    description: 'Scoped to one carrier company, its tankers, F-01/F-04/F-05 proof, and payouts.',
  },
  water_source_portal: {
    label: 'Water Sources Portal',
    prefix: 'src-',
    description: 'Scoped to one well/source profile, permits, extraction logs, and lab tests.',
  },
  beneficiary_portal: {
    label: 'Beneficiary Portal',
    prefix: 'b-',
    description: 'Scoped to one facility site for delivery receipt verification and complaints.',
  },
};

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

  const visibleInvites = useMemo(
    () => listVisibleInvites(invites, actorRole, boundClientId),
    [invites, actorRole, boundClientId],
  );

  const effectiveClientId = isClientActor ? boundClientId ?? '' : clientId;
  const scopedFacilities = useMemo(() => {
    if (!effectiveClientId) return workspace.facilities;
    const filtered = workspace.facilities.filter((f) => f.clientId === effectiveClientId);
    return filtered.length > 0 ? filtered : workspace.facilities;
  }, [workspace.facilities, effectiveClientId]);

  const previewSubdomain = useMemo(
    () =>
      buildPortalSubdomain(
        workspace.info.slug || 'workspace',
        isClientActor ? 'beneficiary_portal' : portalRole,
      ),
    [workspace.info.slug, isClientActor, portalRole],
  );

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
      setFeedback({ kind: 'ok', text: `Copy link manually: ${value}` });
    }
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    await runLocked('create-invite', async () => {
      setFeedback(null);
      if (isWriteBlocked) {
        setFeedback({
          kind: 'err',
          text: 'Write actions are blocked while subscription is suspended.',
        });
        return;
      }

      const effectiveRole: InvitePortalRole = isClientActor ? 'beneficiary_portal' : portalRole;
      const res = await runWithFeedback(
        () =>
          Promise.resolve(
            onCreateInvite({
              portalRole: effectiveRole,
              label: label.trim() || `${INVITE_ROLE_META[effectiveRole].label} Invite`,
              inviteEmail: inviteEmail.trim() || undefined,
              emailDomain: emailDomain.trim() || undefined,
              requireMfa,
              clientId:
                effectiveRole === 'client_portal' || effectiveRole === 'beneficiary_portal'
                  ? effectiveClientId
                  : undefined,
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
        setFeedback({ kind: 'err', text: res.error ?? 'Could not issue portal invite link.' });
        return;
      }

      setLatestIssued(res.invite);
      setLabel('');
      setInviteEmail('');
      setEmailDomain('');
      setRequireMfa(false);
      setFeedback({
        kind: 'ok',
        text: `Hidden ${INVITE_ROLE_META[res.invite.portalRole].label} invite issued for ${res.invite.targetHost}.`,
      });
    });
  }

  function describeScope(inv: PortalInviteLink): string {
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
    return fac ? `${fac.name} (${fac.clientId})` : `Facility #${inv.beneficiaryId ?? '—'}`;
  }

  return (
    <div className="space-y-6">
      {/* Create Form */}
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
            Host- &amp; Role-Locked
          </span>
        </div>

        <form onSubmit={handleSubmit} className="grid grid-cols-1 md:grid-cols-12 gap-3 text-xs">
          {!isClientActor && (
            <div className="md:col-span-3 space-y-1 text-start">
              <label htmlFor="inv-role" className="text-slate-300 font-medium">
                Target Portal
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

          {(portalRole === 'client_portal' || portalRole === 'beneficiary_portal') &&
            !isClientActor && (
              <div className="md:col-span-3 space-y-1">
                <label htmlFor="inv-client" className="text-slate-300 font-medium">
                  Client Scope
                </label>
                <select
                  id="inv-client"
                  value={clientId}
                  onChange={(e) => setClientId(e.target.value)}
                  className="w-full px-3 py-2 rounded-md bg-[#0B1120] border border-slate-700 text-slate-100"
                >
                  {workspace.clients.map((c) => (
                    <option key={c.clientId} value={c.clientId}>
                      {c.clientCode} — {c.clientName}
                    </option>
                  ))}
                </select>
              </div>
            )}

          {!isClientActor && portalRole === 'subcontractor_portal' && (
            <div className="md:col-span-3 space-y-1">
              <label htmlFor="inv-sub" className="text-slate-300 font-medium">
                Subcontractor Scope
              </label>
              <select
                id="inv-sub"
                value={subcontractorId}
                onChange={(e) => setSubcontractorId(e.target.value)}
                className="w-full px-3 py-2 rounded-md bg-[#0B1120] border border-slate-700 text-slate-100"
              >
                {workspace.subcontractors.map((s) => (
                  <option key={s.subcontractorId} value={s.subcontractorId}>
                    {s.vendorCode} — {s.vendorName}
                  </option>
                ))}
              </select>
            </div>
          )}

          {!isClientActor && portalRole === 'water_source_portal' && (
            <div className="md:col-span-3 space-y-1">
              <label htmlFor="inv-src" className="text-slate-300 font-medium">
                Water Source Scope
              </label>
              <select
                id="inv-src"
                value={sourceId}
                onChange={(e) => setSourceId(e.target.value)}
                className="w-full px-3 py-2 rounded-md bg-[#0B1120] border border-slate-700 text-slate-100"
              >
                {(workspace.waterSources ?? []).map((src) => (
                  <option key={src.id} value={src.id}>
                    {src.code} — {src.name}
                  </option>
                ))}
              </select>
            </div>
          )}

          {(isClientActor || portalRole === 'beneficiary_portal') && (
            <div className={isClientActor ? 'md:col-span-4 space-y-1' : 'md:col-span-3 space-y-1'}>
              <label htmlFor="inv-ben" className="text-slate-300 font-medium">
                Beneficiary Facility
              </label>
              <select
                id="inv-ben"
                value={beneficiaryId}
                onChange={(e) => setBeneficiaryId(e.target.value)}
                className="w-full px-3 py-2 rounded-md bg-[#0B1120] border border-slate-700 text-slate-100"
              >
                {scopedFacilities.map((f) => (
                  <option key={f.id} value={f.id}>
                    {f.name} ({f.governorate})
                  </option>
                ))}
              </select>
            </div>
          )}

          <div className="md:col-span-3 space-y-1">
            <label htmlFor="inv-label" className="text-slate-300 font-medium">
              Link Label
            </label>
            <input
              id="inv-label"
              type="text"
              value={label}
              onChange={(e) => setLabel(e.target.value)}
              placeholder="e.g. WASH Focal Point Access"
              className="w-full px-3 py-2 rounded-md bg-[#0B1120] border border-slate-700 text-slate-100 placeholder:text-slate-500"
            />
          </div>

          <div className="md:col-span-3 space-y-1">
            <label htmlFor="inv-email" className="text-slate-300 font-medium">
              Recipient Email (Optional)
            </label>
            <input
              id="inv-email"
              type="email"
              value={inviteEmail}
              onChange={(e) => setInviteEmail(e.target.value)}
              placeholder="contact@partner.org"
              className="w-full px-3 py-2 rounded-md bg-[#0B1120] border border-slate-700 text-slate-100 placeholder:text-slate-500"
            />
          </div>

          <div className="md:col-span-3 space-y-1">
            <label htmlFor="inv-domain" className="text-slate-300 font-medium">
              {t('invites.emailDomainLabel')}
            </label>
            <input
              id="inv-domain"
              type="text"
              dir="ltr"
              value={emailDomain}
              onChange={(e) => setEmailDomain(e.target.value)}
              placeholder="who.int"
              className="w-full px-3 py-2 rounded-md bg-[#0B1120] border border-slate-700 text-slate-100 placeholder:text-slate-500 font-mono"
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

          <div className="md:col-span-2 space-y-1">
            <label htmlFor="inv-ttl" className="text-slate-300 font-medium">
              Expiry (Hours)
            </label>
            <input
              id="inv-ttl"
              type="number"
              min={1}
              max={720}
              value={ttlHours}
              onChange={(e) => setTtlHours(e.target.value)}
              className="w-full px-3 py-2 rounded-md bg-[#0B1120] border border-slate-700 text-slate-100 tabular-nums"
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
              <span>Single-use</span>
            </label>
          </div>

          {!singleUse && (
            <div className="md:col-span-2 space-y-1">
              <label htmlFor="inv-max" className="text-slate-300 font-medium">
                Max Redemptions
              </label>
              <input
                id="inv-max"
                type="number"
                min={2}
                max={50}
                value={maxUses}
                onChange={(e) => setMaxUses(e.target.value)}
                className="w-full px-3 py-2 rounded-md bg-[#0B1120] border border-slate-700 text-slate-100 tabular-nums"
              />
            </div>
          )}

          <div className="md:col-span-3 flex items-end">
            <button
              type="submit"
              disabled={isWriteBlocked}
              className="w-full px-4 py-2 rounded-md text-xs font-medium text-white transition-colors disabled:opacity-50"
              style={{ backgroundColor: 'var(--brand-primary)' }}
            >
              Generate Hidden Link
            </button>
          </div>
        </form>

        <p className="text-[11px] text-slate-400">
          {INVITE_ROLE_META[isClientActor ? 'beneficiary_portal' : portalRole].description}
        </p>

        {feedback && (
          <p
            role={feedback.kind === 'err' ? 'alert' : 'status'}
            className={`text-xs rounded-md px-3 py-2 border ${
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
                Newly Issued Link — {latestIssued.label}
              </span>
              <span className="font-mono text-[11px] text-amber-300">
                Expires {latestIssued.expiresAt.slice(0, 16).replace('T', ' ')} UTC
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <code className="flex-1 min-w-[220px] px-2.5 py-1.5 rounded bg-slate-900 border border-slate-800 text-[11px] text-sky-300 truncate">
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
                Copy Subdomain URL
              </button>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <code className="flex-1 min-w-[220px] px-2.5 py-1.5 rounded bg-slate-900 border border-slate-800 text-[11px] text-slate-300 truncate">
                {latestIssued.previewPath}
              </code>
              <button
                type="button"
                onClick={() => handleCopy(latestIssued.previewPath, `prev-${latestIssued.id}`)}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded border border-slate-700 hover:bg-slate-800 text-slate-200 whitespace-nowrap"
              >
                {copiedId === `prev-${latestIssued.id}` ? (
                  <Check className="w-3.5 h-3.5 text-emerald-400" aria-hidden="true" />
                ) : (
                  <Copy className="w-3.5 h-3.5" aria-hidden="true" />
                )}
                Copy Preview Path
              </button>
              {onOpenPreviewInvite && latestIssued.status === 'active' && (
                <button
                  type="button"
                  onClick={() => onOpenPreviewInvite(latestIssued)}
                  className="inline-flex items-center gap-1 px-3 py-1.5 rounded text-white font-medium whitespace-nowrap"
                  style={{ backgroundColor: 'var(--brand-primary)' }}
                >
                  <ExternalLink className="w-3.5 h-3.5" aria-hidden="true" />
                  Redeem &amp; Open Portal
                </button>
              )}
            </div>
          </div>
        )}
      </section>

      {/* Active / Historical Links Table */}
      <section className="rounded-lg border border-slate-800 bg-[#0F172A] overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-800 flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-semibold text-slate-100">
            Issued Hidden Portal Links ({visibleInvites.length})
          </h3>
          <span className="text-[11px] text-slate-400">
            Tokens are hashed for verification and logged on creation, redemption, revocation, and rejection.
          </span>
        </div>

        {visibleInvites.length === 0 ? (
          <div className="p-6 text-xs text-slate-400">
            No hidden invite links have been issued yet. External partners cannot access their
            isolated portals until a link is created above.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-slate-900/70 text-slate-400 border-b border-slate-800">
                <tr>
                  <th className="py-2.5 px-4 font-medium">Label</th>
                  <th className="py-2.5 px-4 font-medium">Portal &amp; Host</th>
                  <th className="py-2.5 px-4 font-medium">Scoped Entity</th>
                  <th className="py-2.5 px-4 font-medium">Uses</th>
                  <th className="py-2.5 px-4 font-medium">Expires (UTC)</th>
                  <th className="py-2.5 px-4 font-medium">Status</th>
                  <th className="py-2.5 px-4 font-medium text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/80">
                {visibleInvites.map((inv) => (
                  <tr key={inv.id} className="hover:bg-slate-800/30">
                    <td className="py-2.5 px-4">
                      <div className="font-medium text-slate-100">{inv.label}</div>
                      {inv.inviteEmail && (
                        <div className="text-[11px] text-slate-400 dir-ltr">{inv.inviteEmail}</div>
                      )}
                      <div className="flex flex-wrap items-center gap-1.5 mt-0.5">
                        {inv.emailDomain && (
                          <span className="px-1.5 py-0.5 rounded bg-slate-800 text-[10px] font-mono text-sky-300 dir-ltr">
                            @{inv.emailDomain}
                          </span>
                        )}
                        {inv.requireMfa && (
                          <span className="px-1.5 py-0.5 rounded bg-amber-950/60 border border-amber-800/60 text-[10px] text-amber-300">
                            MFA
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
                      <div className="text-slate-200">{INVITE_ROLE_META[inv.portalRole].label}</div>
                      <div className="font-mono text-[11px] text-sky-400">{inv.targetHost}</div>
                    </td>
                    <td className="py-2.5 px-4 text-slate-300">{describeScope(inv)}</td>
                    <td className="py-2.5 px-4 font-mono tabular-nums text-slate-200 whitespace-nowrap">
                      {inv.useCount}/{inv.maxUses}
                    </td>
                    <td className="py-2.5 px-4 font-mono text-[11px] text-slate-400 whitespace-nowrap">
                      {inv.expiresAt.slice(0, 16).replace('T', ' ')}
                    </td>
                    <td className="py-2.5 px-4 whitespace-nowrap">
                      <span
                        className={`px-2 py-0.5 rounded text-[10px] border uppercase ${
                          inv.status === 'active'
                            ? 'bg-emerald-950/60 text-emerald-300 border-emerald-800/70'
                            : inv.status === 'redeemed'
                              ? 'bg-sky-950/60 text-sky-300 border-sky-800/70'
                              : 'bg-red-950/60 text-red-300 border-red-800/70'
                        }`}
                      >
                        {inv.status}
                      </span>
                    </td>
                    <td className="py-2.5 px-4 text-right whitespace-nowrap">
                      <div className="inline-flex items-center gap-1.5">
                        {inv.status === 'active' && inv.rawToken && onOpenPreviewInvite && (
                          <button
                            type="button"
                            onClick={() => onOpenPreviewInvite(inv)}
                            className="inline-flex items-center gap-1 px-2 py-1 rounded border border-sky-700/80 text-sky-200 hover:bg-sky-950/50 text-[10px]"
                          >
                            <ExternalLink className="w-3 h-3" aria-hidden="true" />
                            Open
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
                                    text: `Rotated & resent invite link "${inv.label}". Previous token invalidated.`,
                                  });
                                } else {
                                  setFeedback({
                                    kind: 'err',
                                    text: res.error ?? 'Could not resend invite.',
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
                                    ? { kind: 'ok', text: `Revoked invite link "${inv.label}".` }
                                    : { kind: 'err', text: res.error ?? 'Could not revoke invite.' },
                                );
                              });
                            }}
                            className="inline-flex items-center gap-1 px-2 py-1 rounded border border-red-800/80 text-red-200 hover:bg-red-950/50 text-[10px]"
                          >
                            <ShieldOff className="w-3 h-3" aria-hidden="true" />
                            Revoke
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
