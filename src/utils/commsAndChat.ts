import type { WtsPortalRole } from '../types/erp';

export type ChatLinkType = '' | 'waybill_no' | 'dispatch_trip' | 'water_quality_test' | 'capa_incidents';
export type AttachmentKind = 'document' | 'image' | 'video';
export type CommsChannel = 'email' | 'whatsapp';
export type WebhookEventType =
  | 'dispatch.created'
  | 'lab.approved'
  | 'delivery.confirmed'
  | 'capa.opened'
  | 'invoice.green_lit'
  | 'settlement.paid';
export type ShareArtifactType = 'F-06' | 'F-09' | 'lab_certificate' | 'capa_summary' | 'delivery_summary';
export type FormEvidenceCode =
  | 'F-01'
  | 'F-02'
  | 'F-03'
  | 'F-04'
  | 'F-05'
  | 'F-06'
  | 'F-07'
  | 'F-08'
  | 'F-09'
  | 'capa_incidents';

export interface ChatAttachment {
  id: string;
  filename: string;
  mimeType: string;
  kind: AttachmentKind;
  sizeBytes: number;
  dataUrl?: string;
  exifScrubbed: boolean;
  watermarkTag: string;
  qrProofCode: string;
  signedUrl: string;
  signedExpiresAt: number;
  linkedFormCodes: FormEvidenceCode[];
}

export interface ChatMessageRevision {
  previousBody: string;
  editedByRole: WtsPortalRole;
  editedAt: string;
}

export interface ChatMessage {
  id: string;
  threadId: string;
  senderRole: WtsPortalRole;
  senderLabel: string;
  body: string;
  messageType: 'text' | 'evidence' | 'system' | 'escalation';
  deliveryState: 'sending' | 'delivered' | 'read';
  readByRoles: WtsPortalRole[];
  isCompliancePinned: boolean;
  attachments: ChatAttachment[];
  revisions: ChatMessageRevision[];
  createdAt: string;
}

export interface ChatThread {
  id: string;
  tenantSlug: string;
  roleA: WtsPortalRole;
  partyAId: string;
  roleB: WtsPortalRole;
  partyBId: string;
  titleEn: string;
  titleAr: string;
  linkType: ChatLinkType;
  linkId: string;
  allowClientBeneficiary?: boolean;
  sameClientScope?: boolean;
  updatedAt: string;
  messages: ChatMessage[];
}

export interface ExternalShareLink {
  id: string;
  tenantSlug: string;
  artifactType: ShareArtifactType;
  artifactId: string;
  token: string;
  watermarkText: string;
  requiresPasscode: boolean;
  passcodePreview?: string;
  expiresAt: string;
  maxViews: number;
  viewCount: number;
  revokedAt?: string;
  createdByRole: WtsPortalRole;
}

export interface WebhookSubscription {
  id: string;
  tenantSlug: string;
  name: string;
  targetUrl: string;
  events: WebhookEventType[];
  secretMasked: string;
  active: boolean;
}

export interface WebhookDeliveryLog {
  id: string;
  subscriptionId: string;
  eventType: WebhookEventType;
  signatureHeader: string;
  attemptCount: number;
  status: 'delivered' | 'retrying' | 'dlq';
  lastError?: string;
  createdAt: string;
}

export interface OutboundCommsLog {
  id: string;
  channel: CommsChannel;
  templateKey: 'dispatch_alert' | 'capa_escalation' | 'lab_approved' | 'invoice_green_light';
  recipientRole: WtsPortalRole;
  recipientAddress: string;
  locale: 'en' | 'ar';
  subject: string;
  body: string;
  status: 'sent' | 'deferred_digest';
  redactionVerified: boolean;
  createdAt: string;
}

export interface EscalationRule {
  id: string;
  trigger: 'delay_30m' | 'breakdown' | 'frc_breach' | 'seal_breach';
  labelEn: string;
  labelAr: string;
  channels: Array<'chat' | 'email' | 'whatsapp' | 'webhook'>;
  enabled: boolean;
  bypassQuietHours: boolean;
}

export const WEBHOOK_EVENTS: WebhookEventType[] = [
  'dispatch.created',
  'lab.approved',
  'delivery.confirmed',
  'capa.opened',
  'invoice.green_lit',
  'settlement.paid',
];

export const MAX_CHAT_DOC_IMAGE_BYTES = 15 * 1024 * 1024;
export const MAX_CHAT_VIDEO_BYTES = 25 * 1024 * 1024;

const ALLOWED_EXTS = new Set([
  'pdf', 'xlsx', 'csv', 'docx', 'pptx',
  'png', 'jpg', 'jpeg', 'webp',
  'mp4', 'webm',
]);

const BLOCKED_EXTS = new Set([
  'exe', 'sh', 'bat', 'cmd', 'js', 'mjs', 'html', 'htm',
  'svg', 'php', 'py', 'pptm', 'xlsm', 'docm',
]);

/**
 * Zero-knowledge chat edge firewall:
 * - vendor_admin <-> client_portal | subcontractor_portal | water_source_portal | beneficiary_portal
 * - client_portal <-> beneficiary_portal ONLY when vendor policy enables AND same client scope
 * - Hard deny: client<->subcontractor, client<->source, sub<->beneficiary, source<->sub, source<->beneficiary
 */
export function canRolesChat(
  roleA: WtsPortalRole,
  roleB: WtsPortalRole,
  opts?: { allowClientBeneficiary?: boolean; sameClientScope?: boolean },
): boolean {
  if (roleA === roleB) return roleA === 'vendor_admin';
  const pair = new Set<WtsPortalRole>([roleA, roleB]);
  if (pair.has('vendor_admin')) return true;
  if (pair.has('client_portal') && pair.has('beneficiary_portal')) {
    return Boolean(opts?.allowClientBeneficiary && opts?.sameClientScope);
  }
  return false;
}

export function canActorAccessThread(
  thread: ChatThread,
  actorTenantSlug: string,
  actorRole: WtsPortalRole,
): boolean {
  if (thread.tenantSlug.toLowerCase() !== actorTenantSlug.toLowerCase()) return false;
  if (actorRole === 'vendor_admin') return true;
  if (thread.roleA !== actorRole && thread.roleB !== actorRole) return false;
  return canRolesChat(thread.roleA, thread.roleB, {
    allowClientBeneficiary: thread.allowClientBeneficiary,
    sameClientScope: thread.sameClientScope,
  });
}

export function projectThreadsForRole(
  threads: ChatThread[],
  actorTenantSlug: string,
  actorRole: WtsPortalRole,
): ChatThread[] {
  return threads
    .filter((t) => canActorAccessThread(t, actorTenantSlug, actorRole))
    .map((t) => {
      if (actorRole === 'vendor_admin') return t;
      return {
        ...t,
        partyAId: t.roleA === actorRole ? t.partyAId : 'redacted',
        partyBId: t.roleB === actorRole ? t.partyBId : 'redacted',
      };
    })
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export function validateChatAttachmentFile(params: {
  name: string;
  type: string;
  size: number;
}): { ok: boolean; kind?: AttachmentKind; error?: string } {
  const cleanName = String(params.name || '').trim();
  const ext = cleanName.includes('.') ? cleanName.split('.').pop()!.toLowerCase() : '';
  const mime = String(params.type || '').toLowerCase();

  if (!ext || BLOCKED_EXTS.has(ext) || mime === 'image/svg+xml') {
    return { ok: false, error: `Attachment ".${ext || 'unknown'}" is blocked by security policy.` };
  }
  if (!ALLOWED_EXTS.has(ext)) {
    return { ok: false, error: `Unsupported file type ".${ext}". Allowed: PDF, XLSX, CSV, DOCX, PPTX, PNG, JPG, WebP, MP4, WebM.` };
  }
  const isVideo = ext === 'mp4' || ext === 'webm' || mime.startsWith('video/');
  const isImage = ['png', 'jpg', 'jpeg', 'webp'].includes(ext) || mime.startsWith('image/');
  const cap = isVideo ? MAX_CHAT_VIDEO_BYTES : MAX_CHAT_DOC_IMAGE_BYTES;
  if (params.size <= 0) return { ok: false, error: 'Attachment file is empty.' };
  if (params.size > cap) {
    return { ok: false, error: `File exceeds ${Math.round(cap / (1024 * 1024))} MB limit.` };
  }
  return { ok: true, kind: isVideo ? 'video' : isImage ? 'image' : 'document' };
}

export function buildSignedDownloadMeta(tenantSlug: string, attachmentId: string, ttlSec = 300): {
  signedUrl: string;
  signedExpiresAt: number;
} {
  const exp = Math.floor(Date.now() / 1000) + ttlSec;
  const tag = `${tenantSlug}:${attachmentId}:${exp}`;
  let h = 2166136261;
  for (let i = 0; i < tag.length; i++) {
    h ^= tag.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  const sig = (h >>> 0).toString(16).padStart(8, '0');
  return {
    signedUrl: `/api/chat/attachments/${attachmentId}/download?exp=${exp}&sig=${sig}`,
    signedExpiresAt: exp,
  };
}

export function renderRedactedCommsTemplate(params: {
  templateKey: OutboundCommsLog['templateKey'];
  recipientRole: WtsPortalRole;
  locale: 'en' | 'ar';
  context: Record<string, string | number | undefined>;
}): { subject: string; body: string; strippedFields: string[] } {
  const safe: Record<string, string | number | undefined> = { ...params.context };
  const strippedFields: string[] = [];

  if (params.recipientRole === 'beneficiary_portal' || params.recipientRole === 'client_portal') {
    for (const k of [
      'subcontractorName',
      'subcontractorRate',
      'subcontractorBank',
      'haulageRate',
      'marginUsd',
    ]) {
      if (k in safe) {
        delete safe[k];
        strippedFields.push(k);
      }
    }
  }
  if (params.recipientRole === 'subcontractor_portal' || params.recipientRole === 'water_source_portal') {
    for (const k of ['clientName', 'clientLtaRate', 'clientBudgetCap', 'marginUsd', 'clientBank']) {
      if (k in safe) {
        delete safe[k];
        strippedFields.push(k);
      }
    }
  }

  const ref = String(safe.ref ?? safe.waybillNo ?? 'N/A');
  const frc = String(safe.frcPpm ?? '—');
  const vol = String(safe.volumeL ?? '—');
  const isAr = params.locale === 'ar';

  if (params.templateKey === 'capa_escalation') {
    return {
      strippedFields,
      subject: isAr ? `[CAPA 48h] تصعيد جودة/ختم — ${ref}` : `[CAPA 48h] Quality/Seal Escalation — ${ref}`,
      body: isAr
        ? `تم فتح تذكرة CAPA عاجلة للمرجع ${ref} (الكلور الحر: ${frc} ppm).`
        : `Urgent CAPA opened for ref ${ref} (FRC: ${frc} ppm). Immediate action required.`,
    };
  }
  if (params.templateKey === 'lab_approved') {
    return {
      strippedFields,
      subject: isAr ? `اعتماد فحص مختبر — ${ref}` : `Lab Test Approved — ${ref}`,
      body: isAr
        ? `تم اعتماد فحص جودة المياه للمرجع ${ref} (FRC: ${frc} ppm).`
        : `Water quality test approved for ref ${ref} (FRC: ${frc} ppm).`,
    };
  }
  if (params.templateKey === 'invoice_green_light') {
    return {
      strippedFields,
      subject: isAr ? `إشعار جاهزية الفوترة — ${ref}` : `Invoice Green-Light Notice — ${ref}`,
      body: isAr
        ? `اكتملت مطابقة الاستلام للمرجع ${ref} (${vol} لتر).`
        : `Receipt verification complete for ref ${ref} (${vol} L).`,
    };
  }
  return {
    strippedFields,
    subject: isAr ? `تنبيه إرسالية مياه — ${ref}` : `Water Dispatch Notice — ${ref}`,
    body: isAr
      ? `تم جدولة رحلة للمرجع ${ref} بكمية ${vol} لتر.`
      : `Dispatch scheduled for ref ${ref} (${vol} L).`,
  };
}

export function validateWebhookUrlClient(rawUrl: string): { ok: boolean; error?: string } {
  const cleaned = String(rawUrl || '').trim();
  let parsed: URL;
  try {
    parsed = new URL(cleaned);
  } catch {
    return { ok: false, error: 'Enter a valid https:// webhook URL.' };
  }
  if (parsed.protocol !== 'https:') {
    return { ok: false, error: 'Webhook URL must use https://.' };
  }
  const host = parsed.hostname.toLowerCase();
  if (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '::1' ||
    host === '169.254.169.254' ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
    /^0\./.test(host)
  ) {
    return { ok: false, error: 'Private, loopback, and metadata addresses are blocked by SSRF policy.' };
  }
  return { ok: true };
}

export function shouldDeliverDuringQuietHours(params: {
  quietHoursEnabled: boolean;
  isUrgentSafetyOrCapa: boolean;
}): 'send_now' | 'defer_digest' {
  if (params.isUrgentSafetyOrCapa) return 'send_now';
  return params.quietHoursEnabled ? 'defer_digest' : 'send_now';
}

export function isShareLinkValid(link: ExternalShareLink, nowMs = Date.now()): {
  ok: boolean;
  reason?: string;
} {
  if (link.revokedAt) return { ok: false, reason: 'Link was revoked.' };
  if (nowMs > Date.parse(link.expiresAt)) return { ok: false, reason: 'Link expired.' };
  if (link.viewCount >= link.maxViews) return { ok: false, reason: 'View limit reached.' };
  return { ok: true };
}

export function buildComplianceBundleJson(params: {
  tenantSlug: string;
  role: WtsPortalRole;
  threads: ChatThread[];
}): string {
  const scoped = projectThreadsForRole(params.threads, params.tenantSlug, params.role);
  return JSON.stringify(
    {
      version: '1.0',
      tenantSlug: params.tenantSlug,
      roleScope: params.role,
      exportedAt: new Date().toISOString(),
      threadCount: scoped.length,
      messageCount: scoped.reduce((sum, t) => sum + t.messages.length, 0),
      threads: scoped.map((t) => ({
        id: t.id,
        titleEn: t.titleEn,
        linkType: t.linkType,
        linkId: t.linkId,
        messages: t.messages.map((m) => ({
          id: m.id,
          senderRole: m.senderRole,
          body: m.body,
          pinned: m.isCompliancePinned,
          revisionsCount: m.revisions.length,
          attachmentCount: m.attachments.length,
          createdAt: m.createdAt,
        })),
      })),
    },
    null,
    2,
  );
}

export const DEFAULT_ESCALATION_RULES: EscalationRule[] = [
  {
    id: 'esc-delay',
    trigger: 'delay_30m',
    labelEn: '30-min Dispatch Delay',
    labelAr: 'تأخر الإرسالية 30 دقيقة',
    channels: ['chat', 'whatsapp', 'webhook'],
    enabled: true,
    bypassQuietHours: false,
  },
  {
    id: 'esc-breakdown',
    trigger: 'breakdown',
    labelEn: 'Tanker Breakdown (Deploy Backup)',
    labelAr: 'عطل صهريج (تفعيل البديل)',
    channels: ['chat', 'email', 'whatsapp', 'webhook'],
    enabled: true,
    bypassQuietHours: true,
  },
  {
    id: 'esc-frc',
    trigger: 'frc_breach',
    labelEn: 'FRC Out-of-Range (Immediate CAPA)',
    labelAr: 'تجاوز نسبة الكلور الحر (CAPA فوري)',
    channels: ['chat', 'email', 'whatsapp', 'webhook'],
    enabled: true,
    bypassQuietHours: true,
  },
  {
    id: 'esc-seal',
    trigger: 'seal_breach',
    labelEn: 'Broken/Missing Tanker Seal',
    labelAr: 'كسر أو فقدان ختم الصهريج',
    channels: ['chat', 'email', 'whatsapp', 'webhook'],
    enabled: true,
    bypassQuietHours: true,
  },
];

export function createSeedChatThreads(tenantSlug: string, brandName: string): ChatThread[] {
  const now = '2026-12-24T09:15:00Z';
  return [
    {
      id: `${tenantSlug}-thr-client`,
      tenantSlug,
      roleA: 'vendor_admin',
      partyAId: tenantSlug,
      roleB: 'client_portal',
      partyBId: 'client-primary',
      titleEn: `${brandName} ↔ Client WASH Desk`,
      titleAr: `${brandName} ↔ مكتب العميل`,
      linkType: 'waybill_no',
      linkId: 'WB-2026-0142',
      updatedAt: now,
      messages: [
        {
          id: `${tenantSlug}-m1`,
          threadId: `${tenantSlug}-thr-client`,
          senderRole: 'vendor_admin',
          senderLabel: 'Vendor Dispatch',
          body: 'Confirmed potable dispatch for Al-Sadaqa site. FRC check verified at 0.35 mg/L with intact seal.',
          messageType: 'text',
          deliveryState: 'read',
          readByRoles: ['vendor_admin', 'client_portal'],
          isCompliancePinned: true,
          attachments: [],
          revisions: [],
          createdAt: '2026-12-24T09:10:00Z',
        },
        {
          id: `${tenantSlug}-m2`,
          threadId: `${tenantSlug}-thr-client`,
          senderRole: 'client_portal',
          senderLabel: 'Client WASH',
          body: 'Received. Please keep the signed waybill attached to F-06 for this cycle.',
          messageType: 'text',
          deliveryState: 'read',
          readByRoles: ['client_portal', 'vendor_admin'],
          isCompliancePinned: false,
          attachments: [],
          revisions: [],
          createdAt: now,
        },
      ],
    },
    {
      id: `${tenantSlug}-thr-sub`,
      tenantSlug,
      roleA: 'vendor_admin',
      partyAId: tenantSlug,
      roleB: 'subcontractor_portal',
      partyBId: 'sub-primary',
      titleEn: `${brandName} ↔ Fleet Subcontractor`,
      titleAr: `${brandName} ↔ مقاول الأسطول`,
      linkType: 'dispatch_trip',
      linkId: 'TRIP-8841',
      updatedAt: '2026-12-24T08:45:00Z',
      messages: [
        {
          id: `${tenantSlug}-m3`,
          threadId: `${tenantSlug}-thr-sub`,
          senderRole: 'vendor_admin',
          senderLabel: 'Vendor Dispatch',
          body: 'Upload tanker seal photo via camera before leaving the loading bay.',
          messageType: 'text',
          deliveryState: 'delivered',
          readByRoles: ['vendor_admin'],
          isCompliancePinned: true,
          attachments: [],
          revisions: [],
          createdAt: '2026-12-24T08:45:00Z',
        },
      ],
    },
    {
      id: `${tenantSlug}-thr-source`,
      tenantSlug,
      roleA: 'vendor_admin',
      partyAId: tenantSlug,
      roleB: 'water_source_portal',
      partyBId: 'src-primary',
      titleEn: `${brandName} ↔ Water Source Lab`,
      titleAr: `${brandName} ↔ مختبر مصدر المياه`,
      linkType: 'water_quality_test',
      linkId: 'LAB-2026-091',
      updatedAt: '2026-12-24T07:50:00Z',
      messages: [
        {
          id: `${tenantSlug}-m4`,
          threadId: `${tenantSlug}-thr-source`,
          senderRole: 'water_source_portal',
          senderLabel: 'Source Lab',
          body: 'Morning TDS 410 ppm, pH 7.4, zero coliform. Ready for loading.',
          messageType: 'text',
          deliveryState: 'read',
          readByRoles: ['water_source_portal', 'vendor_admin'],
          isCompliancePinned: true,
          attachments: [],
          revisions: [],
          createdAt: '2026-12-24T07:50:00Z',
        },
      ],
    },
    {
      id: `${tenantSlug}-thr-ben`,
      tenantSlug,
      roleA: 'vendor_admin',
      partyAId: tenantSlug,
      roleB: 'beneficiary_portal',
      partyBId: 'ben-primary',
      titleEn: `${brandName} ↔ Receiving Site Monitor`,
      titleAr: `${brandName} ↔ مسؤول الموقع المستفيد`,
      linkType: 'capa_incidents',
      linkId: 'CAPA-2026-012',
      updatedAt: '2026-12-24T09:00:00Z',
      messages: [
        {
          id: `${tenantSlug}-m5`,
          threadId: `${tenantSlug}-thr-ben`,
          senderRole: 'beneficiary_portal',
          senderLabel: 'Site Receiver',
          body: 'Tanker arrived on time; preparing to verify seal number and take FRC strip photo.',
          messageType: 'text',
          deliveryState: 'read',
          readByRoles: ['beneficiary_portal', 'vendor_admin'],
          isCompliancePinned: false,
          attachments: [],
          revisions: [],
          createdAt: '2026-12-24T09:00:00Z',
        },
      ],
    },
  ];
}
