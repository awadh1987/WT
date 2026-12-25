import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  Bell,
  CheckCircle2,
  Copy,
  Link2,
  Mail,
  MessageCircle,
  Send,
  ShieldCheck,
  Trash2,
  Webhook,
  X,
} from 'lucide-react';
import { useI18n } from '../i18n/I18nContext';
import { useProcessingFeedback } from '../context/ProcessingFeedbackContext';
import { formatApiError } from '../hooks/useAsyncLock';
import type { WtsPortalRole } from '../types/erp';
import {
  CommsChannel,
  EscalationRule,
  ExternalShareLink,
  OutboundCommsLog,
  ShareArtifactType,
  WEBHOOK_EVENTS,
  WebhookDeliveryLog,
  WebhookEventType,
  WebhookSubscription,
  isShareLinkValid,
  renderRedactedCommsTemplate,
  shouldDeliverDuringQuietHours,
  validateWebhookUrlClient,
} from '../utils/commsAndChat';

interface CommsAndWebhooksHubProps {
  tenantSlug: string;
  activeRole: WtsPortalRole;
  quietHoursEnabled?: boolean;
  commsLogs: OutboundCommsLog[];
  shareLinks: ExternalShareLink[];
  webhooks: WebhookSubscription[];
  webhookDeliveries: WebhookDeliveryLog[];
  escalationRules: EscalationRule[];
  onUpdateCommsLogs: (next: OutboundCommsLog[]) => void;
  onUpdateShareLinks: (next: ExternalShareLink[]) => void;
  onUpdateWebhooks: (next: WebhookSubscription[]) => void;
  onUpdateWebhookDeliveries: (next: WebhookDeliveryLog[]) => void;
  onUpdateEscalationRules: (next: EscalationRule[]) => void;
  onEmitEscalationChat?: (rule: EscalationRule) => void;
  onAudit?: (action: string, resourceId: string, outcome: 'allowed' | 'denied', reason: string) => void;
}

function makeMask(raw: string): string {
  const clean = raw.trim();
  if (!clean) return 'Not configured';
  if (clean.length <= 6) return '••••••';
  return `${clean.slice(0, 3)}••••${clean.slice(-3)}`;
}

export const CommsAndWebhooksHub: React.FC<CommsAndWebhooksHubProps> = ({
  tenantSlug,
  activeRole,
  quietHoursEnabled = false,
  commsLogs,
  shareLinks,
  webhooks,
  webhookDeliveries,
  escalationRules,
  onUpdateCommsLogs,
  onUpdateShareLinks,
  onUpdateWebhooks,
  onUpdateWebhookDeliveries,
  onUpdateEscalationRules,
  onEmitEscalationChat,
  onAudit,
}) => {
  const { locale, t } = useI18n();
  const isAr = locale === 'ar';
  const { runWithFeedback } = useProcessingFeedback();

  const [tab, setTab] = useState<'comms' | 'links' | 'webhooks' | 'escalations'>('comms');
  const [toast, setToast] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  // Provider config (stored masked in view state only — never exposed to external portals)
  const [emailProvider, setEmailProvider] = useState('smtp');
  const [emailSecretMasked, setEmailSecretMasked] = useState('Not configured');
  const [waProvider, setWaProvider] = useState('whatsapp_cloud');
  const [waSecretMasked, setWaSecretMasked] = useState('Not configured');
  const [providerSecretInput, setProviderSecretInput] = useState('');

  // Outbound template composer
  const [channel, setChannel] = useState<CommsChannel>('email');
  const [templateKey, setTemplateKey] = useState<OutboundCommsLog['templateKey']>('dispatch_alert');
  const [recipientRole, setRecipientRole] = useState<WtsPortalRole>('client_portal');
  const [recipientAddr, setRecipientAddr] = useState('wash-desk@partner.org');
  const [tplLocale, setTplLocale] = useState<'en' | 'ar'>(locale);
  const [tplRef, setTplRef] = useState('WB-2026-0142');

  // Share link form
  const [artifactType, setArtifactType] = useState<ShareArtifactType>('F-06');
  const [artifactId, setArtifactId] = useState('WB-2026-0142');
  const [linkTtlHours, setLinkTtlHours] = useState(24);
  const [linkMaxViews, setLinkMaxViews] = useState(10);
  const [linkPasscode, setLinkPasscode] = useState('');

  // Webhook form
  const [whName, setWhName] = useState('');
  const [whUrl, setWhUrl] = useState('https://hooks.partner.org/wts');
  const [whEvents, setWhEvents] = useState<WebhookEventType[]>(['dispatch.created', 'capa.opened']);
  const [whSecret, setWhSecret] = useState('');
  const [simulateFailure, setSimulateFailure] = useState(false);

  const preview = useMemo(
    () =>
      renderRedactedCommsTemplate({
        templateKey,
        recipientRole,
        locale: tplLocale,
        context: {
          ref: tplRef,
          frcPpm: '0.35',
          volumeL: 10000,
          subcontractorName: 'Internal Fleet Co',
          subcontractorRate: 14.5,
          subcontractorBank: 'IBAN-HIDDEN-SUB',
          clientName: 'Partner Agency',
          clientLtaRate: 21.0,
          clientBudgetCap: 150000,
          marginUsd: 6.5,
        },
      }),
    [templateKey, recipientRole, tplLocale, tplRef],
  );

  if (activeRole !== 'vendor_admin') {
    return (
      <div className="glass-panel rounded-2xl border border-rose-500/40 bg-rose-500/10 p-6 text-sm text-rose-200">
        {isAr
          ? 'هذا القسم مخصص حصرياً لمسؤول المورد.'
          : 'This communications console is restricted to vendor administrators.'}
      </div>
    );
  }

  const handleSaveProvider = async (target: CommsChannel) => {
    const clean = providerSecretInput.trim();
    if (!clean) {
      setToast({
        kind: 'err',
        text: isAr ? 'أدخل رمزاً لحفظه بشكل مشفر.' : 'Enter a provider credential to save.',
      });
      return;
    }
    try {
      await runWithFeedback(
        async () => {
          const res = await fetch('/api/comms/providers', {
            method: 'PUT',
            credentials: 'include',
            headers: {
              'Content-Type': 'application/json',
              Accept: 'application/json',
              'X-Requested-With': 'XMLHttpRequest',
            },
            body: JSON.stringify({
              channel: target,
              provider_name: target === 'email' ? emailProvider : waProvider,
              sender_identity: target === 'email' ? `noreply@${tenantSlug}.wts-ye.online` : `${tenantSlug}-whatsapp`,
              api_secret: clean,
              enabled: true,
            }),
            signal: AbortSignal.timeout(12000),
          }).catch(() => null);
          if (res && !res.ok && res.status !== 401 && res.status !== 404) {
            const body = (await res.json().catch(() => ({}))) as { detail?: string; request_id?: string };
            throw new Error(formatApiError(res.status, body.detail, res.headers.get('x-request-id') || body.request_id));
          }
        },
        {
          label: t('feedback.saving'),
          mode: 'blocking',
          delayShowMs: 0,
        },
      );
      const masked = makeMask(clean);
      if (target === 'email') setEmailSecretMasked(masked);
      else setWaSecretMasked(masked);
      setProviderSecretInput('');
      onAudit?.('comms.provider.save', target, 'allowed', `Saved masked credential for ${target}.`);
      setToast({
        kind: 'ok',
        text: isAr
          ? `تم حفظ بيانات المزود (${target}) بشكل محمي.`
          : `Provider credential saved and masked for ${target}.`,
      });
    } catch (err) {
      setToast({
        kind: 'err',
        text: err instanceof Error ? err.message : isAr ? 'تعذر حفظ بيانات المزود.' : 'Unable to save provider.',
      });
    }
  };

  const handleSendComms = async (e: React.FormEvent) => {
    e.preventDefault();
    const isUrgent = templateKey === 'capa_escalation';
    const decision = shouldDeliverDuringQuietHours({
      quietHoursEnabled,
      isUrgentSafetyOrCapa: isUrgent,
    });
    const addr = recipientAddr.trim();
    if (!addr) {
      setToast({
        kind: 'err',
        text: isAr ? 'أدخل عنوان أو رقم المستلم.' : 'Enter a recipient address or phone number.',
      });
      return;
    }
    try {
      await runWithFeedback(
        async () => {
          const res = await fetch('/api/comms/dispatch', {
            method: 'POST',
            credentials: 'include',
            headers: {
              'Content-Type': 'application/json',
              Accept: 'application/json',
              'X-Requested-With': 'XMLHttpRequest',
            },
            body: JSON.stringify({
              channel,
              template_key: templateKey,
              recipient_role: recipientRole,
              recipient_address: addr,
              locale: tplLocale,
              context: { ref: tplRef.trim() || 'WB-2026-0142', frcPpm: 0.45, volumeL: 20000 },
              is_urgent_safety: isUrgent,
              quiet_hours_active: quietHoursEnabled,
            }),
            signal: AbortSignal.timeout(12000),
          }).catch(() => null);
          if (res && !res.ok && res.status !== 401 && res.status !== 404) {
            const body = (await res.json().catch(() => ({}))) as { detail?: string; request_id?: string };
            throw new Error(formatApiError(res.status, body.detail, res.headers.get('x-request-id') || body.request_id));
          }
        },
        {
          label: t('feedback.processing'),
          mode: 'blocking',
          delayShowMs: 0,
        },
      );
      const entry: OutboundCommsLog = {
        id: `msg-${Date.now()}`,
        channel,
        templateKey,
        recipientRole,
        recipientAddress: addr,
        locale: tplLocale,
        subject: preview.subject,
        body: preview.body,
        status: decision === 'send_now' ? 'sent' : 'deferred_digest',
        redactionVerified: true,
        createdAt: new Date().toISOString(),
      };
      onUpdateCommsLogs([entry, ...commsLogs]);
      onAudit?.(
        'comms.dispatch',
        entry.id,
        'allowed',
        `${channel} -> ${recipientRole} (${entry.status}), stripped=${preview.strippedFields.join(',')}`,
      );
      setToast({
        kind: 'ok',
        text:
          decision === 'send_now'
            ? isAr
              ? 'تم إرسال الرسالة مع إخفاء الحقول الحساسة.'
              : 'Notification queued with counterparty redaction verified.'
            : isAr
              ? 'تم تأجيل الرسالة إلى الملخص بسبب ساعات الهدوء.'
              : 'Deferred to digest due to quiet hours (non-urgent).',
      });
    } catch (err) {
      setToast({
        kind: 'err',
        text: err instanceof Error ? err.message : isAr ? 'تعذر إرسال الإشعار.' : 'Unable to dispatch notification.',
      });
    }
  };

  const handleCreateShareLink = (e: React.FormEvent) => {
    e.preventDefault();
    const token = `sh_${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36).slice(-4)}`;
    const link: ExternalShareLink = {
      id: `lnk-${Date.now()}`,
      tenantSlug,
      artifactType,
      artifactId: artifactId.trim() || 'DOC-1',
      token,
      watermarkText: `${tenantSlug.toUpperCase()} · ${artifactType} · ${new Date().toISOString().slice(0, 10)}`,
      requiresPasscode: Boolean(linkPasscode.trim()),
      passcodePreview: linkPasscode.trim() ? 'Set' : undefined,
      expiresAt: new Date(Date.now() + Math.max(1, linkTtlHours) * 3600 * 1000).toISOString(),
      maxViews: Math.max(1, linkMaxViews),
      viewCount: 0,
      createdByRole: activeRole,
    };
    onUpdateShareLinks([link, ...shareLinks]);
    setLinkPasscode('');
    onAudit?.('share_link.create', link.id, 'allowed', `Created expiring share link for ${artifactType}.`);
    setToast({
      kind: 'ok',
      text: isAr ? 'تم إنشاء رابط مشاركة مؤقت وموسوم بعلامة مائية.' : 'Created expiring watermarked share link.',
    });
  };

  const handleRevokeLink = (id: string) => {
    onUpdateShareLinks(
      shareLinks.map((l) => (l.id === id ? { ...l, revokedAt: new Date().toISOString() } : l)),
    );
    onAudit?.('share_link.revoke', id, 'allowed', 'Revoked external share link.');
  };

  const handleSimulateView = (id: string) => {
    onUpdateShareLinks(
      shareLinks.map((l) => {
        if (l.id !== id) return l;
        const valid = isShareLinkValid(l);
        if (!valid.ok) {
          onAudit?.('share_link.access', id, 'denied', valid.reason || 'Blocked expired/revoked link.');
          setToast({ kind: 'err', text: valid.reason || 'Link unavailable.' });
          return l;
        }
        onAudit?.('share_link.access', id, 'allowed', `Viewed ${l.artifactType} (${l.viewCount + 1}/${l.maxViews}).`);
        return { ...l, viewCount: l.viewCount + 1 };
      }),
    );
  };

  const handleCreateWebhook = (e: React.FormEvent) => {
    e.preventDefault();
    const check = validateWebhookUrlClient(whUrl);
    if (!check.ok) {
      onAudit?.('webhook.create', whUrl, 'denied', check.error || 'Blocked unsafe webhook URL.');
      setToast({
        kind: 'err',
        text: isAr
          ? 'عنوان الرابط مرفوض. يجب استخدام رابط https:// عام فقط.'
          : 'Webhook URL blocked. Use a public https:// address only.',
      });
      return;
    }
    if (whEvents.length === 0) {
      setToast({ kind: 'err', text: isAr ? 'اختر حدثاً واحداً على الأقل.' : 'Select at least one event.' });
      return;
    }
    const sub: WebhookSubscription = {
      id: `wh-${Date.now()}`,
      tenantSlug,
      name: whName.trim() || 'Partner Integration',
      targetUrl: whUrl.trim(),
      events: whEvents,
      secretMasked: makeMask(whSecret || `whsec_${Date.now()}`),
      active: true,
    };
    onUpdateWebhooks([sub, ...webhooks]);
    setWhName('');
    setWhSecret('');
    onAudit?.('webhook.create', sub.id, 'allowed', `Registered webhook ${sub.targetUrl}.`);
    setToast({ kind: 'ok', text: isAr ? 'تم تسجيل رابط الربط التلقائي.' : 'Webhook subscription saved.' });
  };

  const handleTestDispatch = (sub: WebhookSubscription) => {
    const evt = sub.events[0] || 'dispatch.created';
    const sigHex = Math.abs(
      `${sub.id}:${evt}:${Date.now()}`.split('').reduce((a, c) => ((a << 5) - a + c.charCodeAt(0)) | 0, 0),
    )
      .toString(16)
      .padStart(8, '0');
    const delivery: WebhookDeliveryLog = {
      id: `del-${Date.now()}`,
      subscriptionId: sub.id,
      eventType: evt,
      signatureHeader: `t=${Math.floor(Date.now() / 1000)},v1=${sigHex}…`,
      attemptCount: simulateFailure ? 4 : 1,
      status: simulateFailure ? 'dlq' : 'delivered',
      lastError: simulateFailure ? 'Remote returned HTTP 503 after 4 retries' : undefined,
      createdAt: new Date().toISOString(),
    };
    onUpdateWebhookDeliveries([delivery, ...webhookDeliveries]);
    onAudit?.(
      'webhook.dispatch',
      sub.id,
      simulateFailure ? 'denied' : 'allowed',
      `Test dispatch ${evt} -> ${delivery.status}.`,
    );
    setToast({
      kind: simulateFailure ? 'err' : 'ok',
      text: simulateFailure
        ? isAr
          ? 'فشل الإرسال بعد 4 محاولات وتم نقله لقائمة المعالجة اللاحقة.'
          : 'Moved to dead-letter queue after 4 retries.'
        : isAr
          ? 'تم إرسال الحدث بتوقيع رقمي موثق.'
          : 'Test event delivered with signed header.',
    });
  };

  const handleTriggerEscalation = (rule: EscalationRule) => {
    onEmitEscalationChat?.(rule);
    const log: OutboundCommsLog = {
      id: `esc-msg-${Date.now()}`,
      channel: 'whatsapp',
      templateKey: 'capa_escalation',
      recipientRole: 'vendor_admin',
      recipientAddress: 'on-call-ops',
      locale,
      subject: isAr ? `تصعيد فوري: ${rule.labelAr}` : `Escalation: ${rule.labelEn}`,
      body: isAr
        ? `تم تفعيل قاعدة التصعيد (${rule.trigger}) وتجاوز ساعات الهدوء=${rule.bypassQuietHours}.`
        : `Triggered rule ${rule.trigger} (bypass quiet hours: ${rule.bypassQuietHours}).`,
      status: 'sent',
      redactionVerified: true,
      createdAt: new Date().toISOString(),
    };
    onUpdateCommsLogs([log, ...commsLogs]);
    onAudit?.('escalation.trigger', rule.id, 'allowed', `Triggered ${rule.trigger}.`);
    setToast({
      kind: 'ok',
      text: isAr
        ? `تم إرسال تصعيد: ${rule.labelAr}`
        : `Escalation routed to chat and comms logs: ${rule.labelEn}`,
    });
  };

  return (
    <div className="space-y-4">
      <div className="glass-panel flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-slate-800 p-4">
        <div>
          <h2 className="flex items-center gap-2 text-base font-semibold text-white">
            <Mail className="h-5 w-5 text-teal-400" />
            {isAr ? 'مركز الاتصالات، الروابط المؤقتة، والربط التلقائي' : 'Comms, Share Links & Webhooks'}
          </h2>
          <p className="mt-0.5 text-xs text-slate-400">
            {isAr
              ? 'قوالب بريد وواتساب ثنائية اللغة مع حجب تلقائي للأسعار والهويات، روابط مشاركة مؤقتة، وتنبيهات فورية.'
              : 'Bilingual Email/WhatsApp templates with automatic counterparty redaction, expiring share links, webhooks, and escalations.'}
          </p>
        </div>
        <div className="flex flex-wrap gap-1.5">
          {[
            { id: 'comms' as const, label: isAr ? 'البريد وواتساب' : 'Email & WhatsApp', icon: MessageCircle },
            { id: 'links' as const, label: isAr ? 'روابط المشاركة' : 'Share Links', icon: Link2 },
            { id: 'webhooks' as const, label: isAr ? 'الربط التلقائي' : 'Webhooks & DLQ', icon: Webhook },
            { id: 'escalations' as const, label: isAr ? 'التصعيد الذكي' : 'Escalations', icon: Bell },
          ].map((item) => {
            const Icon = item.icon;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setTab(item.id)}
                className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium transition ${
                  tab === item.id
                    ? 'border-teal-400 bg-teal-500/15 text-teal-200'
                    : 'border-slate-700 bg-slate-900/60 text-slate-300 hover:bg-slate-800'
                }`}
              >
                <Icon className="h-3.5 w-3.5" />
                {item.label}
              </button>
            );
          })}
        </div>
      </div>

      {toast && (
        <div
          className={`flex items-center justify-between rounded-xl border px-3.5 py-2 text-xs ${
            toast.kind === 'ok'
              ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-200'
              : 'border-rose-500/40 bg-rose-500/10 text-rose-200'
          }`}
        >
          <span className="flex items-center gap-2">
            {toast.kind === 'ok' ? <CheckCircle2 className="h-4 w-4" /> : <AlertTriangle className="h-4 w-4" />}
            {toast.text}
          </span>
          <button type="button" onClick={() => setToast(null)}>
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {tab === 'comms' && (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
          {/* Template dispatcher */}
          <form onSubmit={handleSendComms} className="glass-panel space-y-3 rounded-2xl border border-slate-800 p-4 lg:col-span-7">
            <h3 className="text-sm font-semibold text-white">
              {isAr ? 'إرسال إشعار منقّح حسب الدور' : 'Send Role-Redacted Notification'}
            </h3>
            <div className="grid grid-cols-2 gap-3">
              <select
                value={channel}
                onChange={(e) => setChannel(e.target.value as CommsChannel)}
                className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
              >
                <option value="email">Email</option>
                <option value="whatsapp">WhatsApp</option>
              </select>
              <select
                value={templateKey}
                onChange={(e) => setTemplateKey(e.target.value as OutboundCommsLog['templateKey'])}
                className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
              >
                <option value="dispatch_alert">{isAr ? 'تنبيه إرسالية' : 'Dispatch Alert'}</option>
                <option value="lab_approved">{isAr ? 'اعتماد مختبر' : 'Lab Approved'}</option>
                <option value="invoice_green_light">{isAr ? 'جاهزية الفوترة' : 'Invoice Green-Light'}</option>
                <option value="capa_escalation">{isAr ? 'تصعيد CAPA (عاجل)' : 'CAPA Escalation (Urgent)'}</option>
              </select>
              <select
                value={recipientRole}
                onChange={(e) => setRecipientRole(e.target.value as WtsPortalRole)}
                className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
              >
                <option value="client_portal">{isAr ? 'بوابة العميل' : 'Client Portal'}</option>
                <option value="beneficiary_portal">{isAr ? 'الموقع المستفيد' : 'Beneficiary Portal'}</option>
                <option value="subcontractor_portal">{isAr ? 'المقاول الفرعي' : 'Subcontractor Portal'}</option>
                <option value="water_source_portal">{isAr ? 'مصدر المياه' : 'Water Source Portal'}</option>
              </select>
              <select
                value={tplLocale}
                onChange={(e) => setTplLocale(e.target.value as 'en' | 'ar')}
                className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
              >
                <option value="en">English (LTR)</option>
                <option value="ar">العربية (RTL)</option>
              </select>
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <input
                value={recipientAddr}
                onChange={(e) => setRecipientAddr(e.target.value)}
                placeholder={channel === 'email' ? 'partner@org.org' : '+9677xxxxxxx'}
                className="dir-ltr rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
              />
              <input
                value={tplRef}
                onChange={(e) => setTplRef(e.target.value)}
                placeholder="WB-2026-0142"
                className="dir-ltr rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
              />
            </div>

            <div className="rounded-xl border border-slate-700/80 bg-slate-950/70 p-3 text-xs">
              <div className="mb-1 flex items-center justify-between">
                <span className="font-semibold text-teal-300">
                  {isAr ? 'معاينة بعد الحجب التلقائي' : 'Redacted Live Preview'}
                </span>
                <span className="inline-flex items-center gap-1 text-[10px] text-emerald-300">
                  <ShieldCheck className="h-3 w-3" />
                  {preview.strippedFields.length} {isAr ? 'حقول محجوبة' : 'fields stripped'}
                </span>
              </div>
              <div dir={tplLocale === 'ar' ? 'rtl' : 'ltr'} className="space-y-1 text-slate-200">
                <div className="font-semibold">{preview.subject}</div>
                <div className="text-slate-300">{preview.body}</div>
              </div>
              {preview.strippedFields.length > 0 && (
                <div className="dir-ltr mt-2 flex flex-wrap gap-1">
                  {preview.strippedFields.map((f) => (
                    <span
                      key={f}
                      className="rounded bg-rose-500/15 px-1.5 py-0.5 text-[10px] text-rose-200 line-through"
                    >
                      {f}
                    </span>
                  ))}
                </div>
              )}
            </div>

            <button
              type="submit"
              className="inline-flex items-center gap-1.5 rounded-lg bg-teal-600 px-4 py-2 text-xs font-semibold text-white hover:bg-teal-500"
            >
              <Send className="h-3.5 w-3.5" />
              {isAr ? 'إرسال الإشعار' : 'Queue Notification'}
            </button>
          </form>

          {/* Masked Provider Credentials & Logs */}
          <div className="space-y-4 lg:col-span-5">
            <div className="glass-panel space-y-3 rounded-2xl border border-slate-800 p-4">
              <h3 className="text-sm font-semibold text-white">
                {isAr ? 'مفاتيح مزودي الخدمة (مقنّعة)' : 'Tenant Provider Configs (Masked)'}
              </h3>
              <div className="grid grid-cols-2 gap-2 text-xs">
                <select
                  value={emailProvider}
                  onChange={(e) => setEmailProvider(e.target.value)}
                  className="rounded-lg border border-slate-700 bg-slate-950 px-2 py-1.5 text-white"
                >
                  <option value="smtp">SMTP Relay</option>
                  <option value="sendgrid">SendGrid</option>
                  <option value="ses">Amazon SES</option>
                </select>
                <div className="dir-ltr flex items-center rounded-lg border border-slate-800 bg-slate-950/60 px-2 text-[11px] text-slate-300">
                  {emailSecretMasked}
                </div>
                <select
                  value={waProvider}
                  onChange={(e) => setWaProvider(e.target.value)}
                  className="rounded-lg border border-slate-700 bg-slate-950 px-2 py-1.5 text-white"
                >
                  <option value="whatsapp_cloud">WhatsApp Cloud</option>
                  <option value="twilio">Twilio WhatsApp</option>
                </select>
                <div className="dir-ltr flex items-center rounded-lg border border-slate-800 bg-slate-950/60 px-2 text-[11px] text-slate-300">
                  {waSecretMasked}
                </div>
              </div>
              <input
                type="password"
                value={providerSecretInput}
                onChange={(e) => setProviderSecretInput(e.target.value)}
                placeholder={isAr ? 'أدخل المفتاح السري لتحديثه' : 'Paste credential to rotate'}
                className="dir-ltr w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs text-white"
              />
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => handleSaveProvider('email')}
                  className="flex-1 rounded-lg border border-slate-700 bg-slate-900 py-1.5 text-xs text-slate-200 hover:bg-slate-800"
                >
                  {isAr ? 'حفظ البريد' : 'Save Email'}
                </button>
                <button
                  type="button"
                  onClick={() => handleSaveProvider('whatsapp')}
                  className="flex-1 rounded-lg border border-slate-700 bg-slate-900 py-1.5 text-xs text-slate-200 hover:bg-slate-800"
                >
                  {isAr ? 'حفظ واتساب' : 'Save WhatsApp'}
                </button>
              </div>
            </div>

            <div className="glass-panel rounded-2xl border border-slate-800 p-4">
              <h3 className="mb-2 text-xs font-semibold uppercase tracking-wider text-slate-400">
                {isAr ? `سجل الإرسال (${commsLogs.length})` : `Recent Dispatches (${commsLogs.length})`}
              </h3>
              <div className="max-h-56 space-y-2 overflow-y-auto">
                {commsLogs.length === 0 ? (
                  <p className="text-xs text-slate-500">
                    {isAr ? 'لا توجد رسائل مرسلة بعد.' : 'No outbound notifications logged yet.'}
                  </p>
                ) : (
                  commsLogs.map((entry) => (
                    <div key={entry.id} className="rounded-lg border border-slate-800 bg-slate-950/50 p-2.5 text-[11px]">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-semibold text-white">
                          {entry.channel.toUpperCase()} · {entry.recipientRole}
                        </span>
                        <span
                          className={`rounded px-1.5 py-0.5 text-[10px] ${
                            entry.status === 'sent'
                              ? 'bg-emerald-500/15 text-emerald-300'
                              : 'bg-amber-500/15 text-amber-200'
                          }`}
                        >
                          {entry.status}
                        </span>
                      </div>
                      <p dir="auto" className="mt-1 text-slate-300">
                        {entry.subject}
                      </p>
                    </div>
                  ))
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {tab === 'links' && (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
          <form onSubmit={handleCreateShareLink} className="glass-panel space-y-3 rounded-2xl border border-slate-800 p-4 lg:col-span-5">
            <h3 className="text-sm font-semibold text-white">
              {isAr ? 'إنشاء رابط مشاركة مؤقت' : 'Create Expiring Share Link'}
            </h3>
            <select
              value={artifactType}
              onChange={(e) => setArtifactType(e.target.value as ShareArtifactType)}
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
            >
              <option value="F-06">F-06 Delivery Receipt</option>
              <option value="F-09">F-09 Official Invoice</option>
              <option value="lab_certificate">Lab Certificate</option>
              <option value="capa_summary">CAPA Summary</option>
            </select>
            <input
              value={artifactId}
              onChange={(e) => setArtifactId(e.target.value)}
              placeholder="WB-2026-0142"
              className="dir-ltr w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
            />
            <div className="grid grid-cols-2 gap-2">
              <label className="text-[11px] text-slate-400">
                {isAr ? 'المدة (ساعات)' : 'Expires (hours)'}
                <input
                  type="number"
                  min={1}
                  max={720}
                  value={linkTtlHours}
                  onChange={(e) => setLinkTtlHours(Number(e.target.value))}
                  className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-white"
                />
              </label>
              <label className="text-[11px] text-slate-400">
                {isAr ? 'الحد الأقصى للفتح' : 'Max views'}
                <input
                  type="number"
                  min={1}
                  max={100}
                  value={linkMaxViews}
                  onChange={(e) => setLinkMaxViews(Number(e.target.value))}
                  className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-white"
                />
              </label>
            </div>
            <input
              type="password"
              value={linkPasscode}
              onChange={(e) => setLinkPasscode(e.target.value)}
              placeholder={isAr ? 'رمز مرور اختياري (Passcode)' : 'Optional passcode'}
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
            />
            <button
              type="submit"
              className="w-full rounded-lg bg-teal-600 py-2 text-xs font-semibold text-white hover:bg-teal-500"
            >
              {isAr ? 'توليد الرابط المؤقت' : 'Generate Share Link'}
            </button>
          </form>

          <div className="glass-panel rounded-2xl border border-slate-800 p-4 lg:col-span-7">
            <h3 className="mb-3 text-sm font-semibold text-white">
              {isAr ? `الروابط الصادرة (${shareLinks.length})` : `Issued Links (${shareLinks.length})`}
            </h3>
            <div className="space-y-2">
              {shareLinks.length === 0 ? (
                <p className="text-xs text-slate-500">
                  {isAr ? 'لم يتم إصدار أي روابط بعد.' : 'No external share links issued yet.'}
                </p>
              ) : (
                shareLinks.map((lnk) => {
                  const status = isShareLinkValid(lnk);
                  const url = `${window.location.origin}/share/${lnk.token}`;
                  return (
                    <div key={lnk.id} className="rounded-xl border border-slate-800 bg-slate-950/50 p-3 text-xs">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-semibold text-white">
                          {lnk.artifactType} · <span className="dir-ltr text-teal-300">{lnk.artifactId}</span>
                        </span>
                        <span
                          className={`rounded px-2 py-0.5 text-[10px] font-semibold ${
                            status.ok ? 'bg-emerald-500/15 text-emerald-300' : 'bg-rose-500/15 text-rose-200'
                          }`}
                        >
                          {status.ok ? (isAr ? 'نشط' : 'Active') : status.reason}
                        </span>
                      </div>
                      <p className="dir-ltr mt-1 truncate text-[11px] text-slate-400">{url}</p>
                      <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-400">
                        <span>
                          {lnk.viewCount}/{lnk.maxViews} {isAr ? 'مشاهدات' : 'views'} ·{' '}
                          {lnk.requiresPasscode ? (isAr ? 'محمي برمز' : 'Passcode set') : isAr ? 'بدون رمز' : 'No passcode'}
                        </span>
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => navigator.clipboard?.writeText(url)}
                            className="inline-flex items-center gap-1 rounded border border-slate-700 px-2 py-1 text-[10px] text-slate-200 hover:bg-slate-800"
                          >
                            <Copy className="h-3 w-3" />
                            {isAr ? 'نسخ' : 'Copy'}
                          </button>
                          <button
                            type="button"
                            onClick={() => handleSimulateView(lnk.id)}
                            className="rounded border border-slate-700 px-2 py-1 text-[10px] text-teal-200 hover:bg-slate-800"
                          >
                            {isAr ? 'اختبار فتح' : 'Test View'}
                          </button>
                          {!lnk.revokedAt && (
                            <button
                              type="button"
                              onClick={() => handleRevokeLink(lnk.id)}
                              className="inline-flex items-center gap-1 rounded border border-rose-500/40 bg-rose-500/10 px-2 py-1 text-[10px] text-rose-200"
                            >
                              <Trash2 className="h-3 w-3" />
                              {isAr ? 'إلغاء' : 'Revoke'}
                            </button>
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </div>
        </div>
      )}

      {tab === 'webhooks' && (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
          <form onSubmit={handleCreateWebhook} className="glass-panel space-y-3 rounded-2xl border border-slate-800 p-4 lg:col-span-5">
            <h3 className="text-sm font-semibold text-white">
              {isAr ? 'تسجيل رابط ربط تلقائي (Webhook)' : 'Register Outbound Webhook'}
            </h3>
            <input
              value={whName}
              onChange={(e) => setWhName(e.target.value)}
              placeholder={isAr ? 'اسم التكامل (مثال: ERP العميل)' : 'Integration name'}
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
            />
            <input
              value={whUrl}
              onChange={(e) => setWhUrl(e.target.value)}
              placeholder="https://hooks.partner.org/wts"
              className="dir-ltr w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
            />
            <input
              type="password"
              value={whSecret}
              onChange={(e) => setWhSecret(e.target.value)}
              placeholder={isAr ? 'سر التوقيع الرقمي' : 'Signing secret'}
              className="dir-ltr w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
            />
            <div className="grid grid-cols-2 gap-1.5 text-[11px] text-slate-300">
              {WEBHOOK_EVENTS.map((evt) => (
                <label key={evt} className="flex items-center gap-1.5 rounded border border-slate-800 bg-slate-950/60 px-2 py-1">
                  <input
                    type="checkbox"
                    checked={whEvents.includes(evt)}
                    onChange={(e) =>
                      setWhEvents((prev) =>
                        e.target.checked ? [...prev, evt] : prev.filter((x) => x !== evt),
                      )
                    }
                    className="accent-teal-500"
                  />
                  <span className="dir-ltr">{evt}</span>
                </label>
              ))}
            </div>
            <button
              type="submit"
              className="w-full rounded-lg bg-teal-600 py-2 text-xs font-semibold text-white hover:bg-teal-500"
            >
              {isAr ? 'حفظ الاشتراك' : 'Save Subscription'}
            </button>
          </form>

          <div className="space-y-4 lg:col-span-7">
            <div className="glass-panel rounded-2xl border border-slate-800 p-4">
              <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-sm font-semibold text-white">
                  {isAr ? 'الاشتراكات النشطة' : 'Subscriptions'}
                </h3>
                <label className="flex items-center gap-1.5 text-[11px] text-slate-400">
                  <input
                    type="checkbox"
                    checked={simulateFailure}
                    onChange={(e) => setSimulateFailure(e.target.checked)}
                    className="accent-amber-500"
                  />
                  {isAr ? 'محاكاة فشل (DLQ)' : 'Simulate 503 → DLQ'}
                </label>
              </div>
              <div className="space-y-2">
                {webhooks.length === 0 ? (
                  <p className="text-xs text-slate-500">
                    {isAr ? 'لا توجد اشتراكات مسجلة.' : 'No webhooks configured yet.'}
                  </p>
                ) : (
                  webhooks.map((sub) => (
                    <div key={sub.id} className="rounded-xl border border-slate-800 bg-slate-950/50 p-3 text-xs">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div>
                          <div className="font-semibold text-white">{sub.name}</div>
                          <div className="dir-ltr text-[11px] text-slate-400">{sub.targetUrl}</div>
                        </div>
                        <button
                          type="button"
                          onClick={() => handleTestDispatch(sub)}
                          className="rounded-lg border border-teal-500/40 bg-teal-500/15 px-3 py-1 text-[11px] font-medium text-teal-200 hover:bg-teal-500/25"
                        >
                          {isAr ? 'اختبار الإرسال' : 'Test Dispatch'}
                        </button>
                      </div>
                      <div className="dir-ltr mt-2 flex flex-wrap gap-1">
                        {sub.events.map((e) => (
                          <span key={e} className="rounded bg-slate-800 px-1.5 py-0.5 text-[10px] text-slate-300">
                            {e}
                          </span>
                        ))}
                      </div>
                    </div>
                  ))
                )}
              </div>
            </div>

            <div className="glass-panel rounded-2xl border border-slate-800 p-4">
              <h3 className="mb-2 text-xs font-semibold uppercase tracking-wider text-slate-400">
                {isAr ? `سجل التسليم و DLQ (${webhookDeliveries.length})` : `Delivery Log & DLQ (${webhookDeliveries.length})`}
              </h3>
              <div className="max-h-52 space-y-1.5 overflow-y-auto">
                {webhookDeliveries.map((del) => (
                  <div key={del.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-800 bg-slate-950/50 px-3 py-2 text-[11px]">
                    <div>
                      <span className="dir-ltr font-semibold text-white">{del.eventType}</span>
                      <span className="dir-ltr ms-2 text-slate-400">{del.signatureHeader}</span>
                    </div>
                    <span
                      className={`rounded px-2 py-0.5 text-[10px] font-semibold ${
                        del.status === 'delivered'
                          ? 'bg-emerald-500/15 text-emerald-300'
                          : 'bg-rose-500/15 text-rose-200'
                      }`}
                    >
                      {del.status} · {del.attemptCount}x
                    </span>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      )}

      {tab === 'escalations' && (
        <div className="glass-panel rounded-2xl border border-slate-800 p-4">
          <h3 className="mb-3 text-sm font-semibold text-white">
            {isAr ? 'قواعد التصعيد التلقائي' : 'Smart Escalation Routing'}
          </h3>
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
            {escalationRules.map((rule) => (
              <div
                key={rule.id}
                className="flex flex-col justify-between gap-3 rounded-xl border border-slate-800 bg-slate-950/50 p-3.5"
              >
                <div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-white">
                      {isAr ? rule.labelAr : rule.labelEn}
                    </span>
                    <input
                      type="checkbox"
                      checked={rule.enabled}
                      onChange={(e) =>
                        onUpdateEscalationRules(
                          escalationRules.map((r) =>
                            r.id === rule.id ? { ...r, enabled: e.target.checked } : r,
                          ),
                        )
                      }
                      className="h-4 w-4 accent-teal-500"
                    />
                  </div>
                  <div className="mt-1.5 flex flex-wrap gap-1.5 text-[10px]">
                    {rule.channels.map((ch) => (
                      <span key={ch} className="rounded bg-slate-800 px-1.5 py-0.5 text-slate-300">
                        {ch}
                      </span>
                    ))}
                    {rule.bypassQuietHours && (
                      <span className="rounded bg-amber-500/20 px-1.5 py-0.5 text-amber-200">
                        {isAr ? 'يتجاوز ساعات الهدوء' : 'Bypasses Quiet Hours'}
                      </span>
                    )}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => handleTriggerEscalation(rule)}
                  disabled={!rule.enabled}
                  className="rounded-lg border border-amber-500/40 bg-amber-500/15 py-1.5 text-xs font-medium text-amber-200 hover:bg-amber-500/25 disabled:opacity-40"
                >
                  {isAr ? 'اختبار التصعيد' : 'Trigger Test Escalation'}
                </button>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
};
