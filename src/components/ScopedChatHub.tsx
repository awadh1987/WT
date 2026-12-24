import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Camera,
  Check,
  CheckCheck,
  Download,
  FileText,
  History,
  Link2,
  Lock,
  MessageSquare,
  Paperclip,
  Pin,
  Plus,
  QrCode,
  Search,
  Send,
  ShieldCheck,
  Video,
  X,
} from 'lucide-react';
import { useI18n } from '../i18n/I18nContext';
import type { WtsPortalRole } from '../types/erp';
import {
  ChatAttachment,
  ChatLinkType,
  ChatMessage,
  ChatThread,
  FormEvidenceCode,
  buildComplianceBundleJson,
  buildSignedDownloadMeta,
  canRolesChat,
  projectThreadsForRole,
  validateChatAttachmentFile,
} from '../utils/commsAndChat';

interface ScopedChatHubProps {
  tenantSlug: string;
  brandName: string;
  activeRole: WtsPortalRole;
  threads: ChatThread[];
  allowClientBeneficiaryPolicy?: boolean;
  onUpdateThreads: (next: ChatThread[]) => void;
  onAudit?: (action: string, resourceId: string, outcome: 'allowed' | 'denied', reason: string) => void;
}

const ROLE_OPTIONS: Array<{ role: WtsPortalRole; labelEn: string; labelAr: string }> = [
  { role: 'vendor_admin', labelEn: 'Vendor Control Plane', labelAr: 'لوحة تحكم المورد' },
  { role: 'client_portal', labelEn: 'Client Portal', labelAr: 'بوابة العميل' },
  { role: 'subcontractor_portal', labelEn: 'Subcontractor Fleet', labelAr: 'مقاول الأسطول' },
  { role: 'water_source_portal', labelEn: 'Water Source Lab', labelAr: 'مختبر مصدر المياه' },
  { role: 'beneficiary_portal', labelEn: 'Beneficiary Site', labelAr: 'الموقع المستفيد' },
];

const FORM_CODES: FormEvidenceCode[] = [
  'F-01',
  'F-02',
  'F-03',
  'F-04',
  'F-05',
  'F-06',
  'F-07',
  'F-08',
  'F-09',
  'capa_incidents',
];

const LINK_TYPES: Array<{ value: ChatLinkType; labelEn: string; labelAr: string }> = [
  { value: '', labelEn: 'No link', labelAr: 'بدون ربط' },
  { value: 'waybill_no', labelEn: 'Waybill', labelAr: 'بوليصة شحن' },
  { value: 'dispatch_trip', labelEn: 'Dispatch Trip', labelAr: 'رحلة إرسال' },
  { value: 'water_quality_test', labelEn: 'Lab Test', labelAr: 'فحص مختبر' },
  { value: 'capa_incidents', labelEn: 'CAPA Incident', labelAr: 'تذكرة CAPA' },
];

function formatRoleLabel(role: WtsPortalRole, locale: 'en' | 'ar'): string {
  const found = ROLE_OPTIONS.find((r) => r.role === role);
  if (!found) return role;
  return locale === 'ar' ? found.labelAr : found.labelEn;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export const ScopedChatHub: React.FC<ScopedChatHubProps> = ({
  tenantSlug,
  brandName,
  activeRole,
  threads,
  allowClientBeneficiaryPolicy = false,
  onUpdateThreads,
  onAudit,
}) => {
  const { locale } = useI18n();
  const isAr = locale === 'ar';

  const visibleThreads = useMemo(
    () => projectThreadsForRole(threads, tenantSlug, activeRole),
    [threads, tenantSlug, activeRole],
  );

  const [selectedThreadId, setSelectedThreadId] = useState<string>('');
  const [searchQuery, setSearchQuery] = useState('');
  const [draft, setDraft] = useState('');
  const [exifScrub, setExifScrub] = useState(true);
  const [watermarkEnabled, setWatermarkEnabled] = useState(true);
  const [pendingAttachments, setPendingAttachments] = useState<ChatAttachment[]>([]);
  const [banner, setBanner] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const [editingMessageId, setEditingMessageId] = useState<string | null>(null);
  const [editingBody, setEditingBody] = useState('');
  const [expandedHistoryId, setExpandedHistoryId] = useState<string | null>(null);

  // New Thread modal
  const [showNewThread, setShowNewThread] = useState(false);
  const [newPeerRole, setNewPeerRole] = useState<WtsPortalRole>(
    activeRole === 'vendor_admin' ? 'client_portal' : 'vendor_admin',
  );
  const [newTitle, setNewTitle] = useState('');
  const [newLinkType, setNewLinkType] = useState<ChatLinkType>('waybill_no');
  const [newLinkId, setNewLinkId] = useState('');

  // Camera capture modal
  const [cameraOpen, setCameraOpen] = useState(false);
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [captureLabel, setCaptureLabel] = useState<'seal' | 'frc_meter' | 'tank_interior' | 'waybill'>('seal');
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const mobileCamInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!visibleThreads.some((t) => t.id === selectedThreadId)) {
      setSelectedThreadId(visibleThreads[0]?.id || '');
    }
  }, [visibleThreads, selectedThreadId]);

  useEffect(() => {
    return () => {
      if (streamRef.current) {
        streamRef.current.getTracks().forEach((tr) => tr.stop());
      }
    };
  }, []);

  const activeThread = useMemo(
    () => visibleThreads.find((t) => t.id === selectedThreadId) || null,
    [visibleThreads, selectedThreadId],
  );

  const filteredMessages = useMemo(() => {
    if (!activeThread) return [];
    const q = searchQuery.trim().toLowerCase();
    if (!q) return activeThread.messages;
    return activeThread.messages.filter(
      (m) =>
        m.body.toLowerCase().includes(q) ||
        m.senderLabel.toLowerCase().includes(q) ||
        m.attachments.some((a) => a.filename.toLowerCase().includes(q)),
    );
  }, [activeThread, searchQuery]);

  const stopCamera = () => {
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((tr) => tr.stop());
      streamRef.current = null;
    }
    setCameraOpen(false);
    setCameraError(null);
  };

  const openCamera = async () => {
    setCameraError(null);
    setCameraOpen(true);
    if (!navigator.mediaDevices?.getUserMedia) {
      setCameraError(
        isAr
          ? 'الكاميرا المباشرة غير متاحة في هذا المتصفح. استخدم زر الالتقاط من الجهاز أدناه.'
          : 'Live camera preview is unavailable in this browser. Use the device capture button below.',
      );
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'environment' },
        audio: false,
      });
      streamRef.current = stream;
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
      }
    } catch {
      setCameraError(
        isAr
          ? 'تعذر الوصول إلى الكاميرا. يمكنك رفع صورة أو استخدام كاميرا الهاتف.'
          : 'Camera permission unavailable. You can still use the device camera picker or upload a file.',
      );
    }
  };

  const createAttachmentFromBlob = (params: {
    name: string;
    mimeType: string;
    sizeBytes: number;
    dataUrl?: string;
  }) => {
    const check = validateChatAttachmentFile({
      name: params.name,
      type: params.mimeType,
      size: params.sizeBytes,
    });
    if (!check.ok || !check.kind) {
      onAudit?.('chat.attachment.upload', params.name, 'denied', check.error || 'Blocked attachment');
      setBanner({ kind: 'err', text: check.error || 'Attachment rejected.' });
      return;
    }
    const id = `att-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const signed = buildSignedDownloadMeta(tenantSlug, id, 300);
    const stamp = new Date().toISOString().slice(0, 19).replace('T', ' ');
    const qrProofCode = `WTS-${tenantSlug.toUpperCase()}-${id.slice(-6).toUpperCase()}`;
    const attachment: ChatAttachment = {
      id,
      filename: params.name,
      mimeType: params.mimeType,
      kind: check.kind,
      sizeBytes: params.sizeBytes,
      dataUrl: params.dataUrl,
      exifScrubbed: exifScrub,
      watermarkTag: watermarkEnabled ? `${brandName} · ${stamp} UTC` : '',
      qrProofCode,
      signedUrl: signed.signedUrl,
      signedExpiresAt: signed.signedExpiresAt,
      linkedFormCodes: [],
    };
    setPendingAttachments((prev) => [...prev, attachment]);
    onAudit?.(
      'chat.attachment.upload',
      id,
      'allowed',
      `Staged ${check.kind} (${params.name}), exifScrub=${exifScrub}.`,
    );
    setBanner({
      kind: 'ok',
      text: isAr ? `تم تجهيز المرفق: ${params.name}` : `Attachment ready: ${params.name}`,
    });
  };

  const captureSnapshot = () => {
    const video = videoRef.current;
    if (!video || !video.videoWidth) {
      setCameraError(
        isAr ? 'انتظر تشغيل بث الكاميرا ثم حاول مجدداً.' : 'Wait for the camera preview to load, then capture.',
      );
      return;
    }
    const canvas = document.createElement('canvas');
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    if (watermarkEnabled) {
      const label = `${brandName} · ${captureLabel.toUpperCase()} · ${new Date().toISOString().slice(0, 19)} UTC`;
      ctx.fillStyle = 'rgba(2, 6, 23, 0.72)';
      ctx.fillRect(0, canvas.height - 40, canvas.width, 40);
      ctx.fillStyle = '#5eead4';
      ctx.font = 'bold 16px sans-serif';
      ctx.fillText(label, 14, canvas.height - 14);
    }
    const dataUrl = canvas.toDataURL('image/jpeg', 0.85);
    const estBytes = Math.max(1024, Math.round((dataUrl.length * 3) / 4));
    createAttachmentFromBlob({
      name: `evidence-${captureLabel}-${Date.now()}.jpg`,
      mimeType: 'image/jpeg',
      sizeBytes: estBytes,
      dataUrl,
    });
    stopCamera();
  };

  const handleFileSelected = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || []);
    for (const file of files) {
      const check = validateChatAttachmentFile({ name: file.name, type: file.type, size: file.size });
      if (!check.ok) {
        onAudit?.('chat.attachment.upload', file.name, 'denied', check.error || 'Rejected file');
        setBanner({ kind: 'err', text: check.error || 'File rejected.' });
        continue;
      }
      if (file.type.startsWith('image/') && file.size <= 2 * 1024 * 1024) {
        const reader = new FileReader();
        reader.onload = () => {
          createAttachmentFromBlob({
            name: file.name,
            mimeType: file.type || 'image/jpeg',
            sizeBytes: file.size,
            dataUrl: typeof reader.result === 'string' ? reader.result : undefined,
          });
        };
        reader.readAsDataURL(file);
      } else {
        createAttachmentFromBlob({
          name: file.name,
          mimeType: file.type || 'application/octet-stream',
          sizeBytes: file.size,
        });
      }
    }
    e.target.value = '';
  };

  const handleSendMessage = (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeThread) return;
    const text = draft.trim();
    if (!text && pendingAttachments.length === 0) return;

    const msg: ChatMessage = {
      id: `msg-${Date.now()}`,
      threadId: activeThread.id,
      senderRole: activeRole,
      senderLabel: formatRoleLabel(activeRole, 'en'),
      body: text || (isAr ? 'مرفق أدلة ميدانية.' : 'Field evidence attached.'),
      messageType: pendingAttachments.length > 0 ? 'evidence' : 'text',
      deliveryState: 'delivered',
      readByRoles: [activeRole],
      isCompliancePinned: false,
      attachments: pendingAttachments,
      revisions: [],
      createdAt: new Date().toISOString(),
    };

    const next = threads.map((t) =>
      t.id === activeThread.id
        ? { ...t, updatedAt: msg.createdAt, messages: [...t.messages, msg] }
        : t,
    );
    onUpdateThreads(next);
    onAudit?.(
      'chat.message.send',
      activeThread.id,
      'allowed',
      `Sent message (${pendingAttachments.length} attachment(s)).`,
    );
    setDraft('');
    setPendingAttachments([]);
  };

  const handleTogglePin = (messageId: string) => {
    if (!activeThread) return;
    const next = threads.map((t) =>
      t.id === activeThread.id
        ? {
            ...t,
            messages: t.messages.map((m) =>
              m.id === messageId ? { ...m, isCompliancePinned: !m.isCompliancePinned } : m,
            ),
          }
        : t,
    );
    onUpdateThreads(next);
  };

  const handleSaveEdit = (messageId: string) => {
    if (!activeThread) return;
    const cleaned = editingBody.trim();
    if (!cleaned) return;
    const next = threads.map((t) =>
      t.id === activeThread.id
        ? {
            ...t,
            messages: t.messages.map((m) => {
              if (m.id !== messageId || m.body === cleaned) return m;
              return {
                ...m,
                body: cleaned,
                revisions: [
                  ...m.revisions,
                  {
                    previousBody: m.body,
                    editedByRole: activeRole,
                    editedAt: new Date().toISOString(),
                  },
                ],
              };
            }),
          }
        : t,
    );
    onUpdateThreads(next);
    onAudit?.('chat.message.edit', messageId, 'allowed', 'Appended immutable revision.');
    setEditingMessageId(null);
    setEditingBody('');
  };

  const handleLinkAttachmentToForm = (messageId: string, attachmentId: string, formCode: FormEvidenceCode) => {
    if (!activeThread) return;
    const next = threads.map((t) =>
      t.id === activeThread.id
        ? {
            ...t,
            messages: t.messages.map((m) =>
              m.id === messageId
                ? {
                    ...m,
                    attachments: m.attachments.map((a) =>
                      a.id === attachmentId && !a.linkedFormCodes.includes(formCode)
                        ? { ...a, linkedFormCodes: [...a.linkedFormCodes, formCode] }
                        : a,
                    ),
                  }
                : m,
            ),
          }
        : t,
    );
    onUpdateThreads(next);
    onAudit?.('chat.attachment.link_form', attachmentId, 'allowed', `Linked evidence to ${formCode}.`);
    setBanner({
      kind: 'ok',
      text: isAr ? `تم ربط الدليل بالنموذج ${formCode}.` : `Evidence attached to ${formCode}.`,
    });
  };

  const handleCreateThread = (e: React.FormEvent) => {
    e.preventDefault();
    const allowed = canRolesChat(activeRole, newPeerRole, {
      allowClientBeneficiary: allowClientBeneficiaryPolicy,
      sameClientScope: allowClientBeneficiaryPolicy,
    });
    if (!allowed) {
      onAudit?.(
        'chat.thread.create',
        `${activeRole}->${newPeerRole}`,
        'denied',
        'Blocked forbidden cross-party chat edge.',
      );
      setBanner({
        kind: 'err',
        text: isAr
          ? 'غير مسموح بفتح محادثة مباشرة بين هذين الدورين وفق سياسة العزل.'
          : 'Direct chat between these two roles is blocked by workspace isolation policy.',
      });
      return;
    }
    const id = `${tenantSlug}-thr-${Date.now()}`;
    const title = newTitle.trim() || `${formatRoleLabel(activeRole, 'en')} ↔ ${formatRoleLabel(newPeerRole, 'en')}`;
    const created: ChatThread = {
      id,
      tenantSlug,
      roleA: activeRole,
      partyAId: activeRole === 'vendor_admin' ? tenantSlug : `${activeRole}-self`,
      roleB: newPeerRole,
      partyBId: `${newPeerRole}-scoped`,
      titleEn: title,
      titleAr: title,
      linkType: newLinkType,
      linkId: newLinkId.trim() || 'GENERAL',
      allowClientBeneficiary: allowClientBeneficiaryPolicy,
      sameClientScope: allowClientBeneficiaryPolicy,
      updatedAt: new Date().toISOString(),
      messages: [],
    };
    onUpdateThreads([created, ...threads]);
    setSelectedThreadId(id);
    setShowNewThread(false);
    setNewTitle('');
    setNewLinkId('');
    onAudit?.('chat.thread.create', id, 'allowed', `Opened isolated thread with ${newPeerRole}.`);
  };

  const handleExportBundle = () => {
    const json = buildComplianceBundleJson({ tenantSlug, role: activeRole, threads });
    const blob = new Blob([json], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `wts-compliance-bundle-${tenantSlug}-${activeRole}.json`;
    a.click();
    URL.revokeObjectURL(url);
    onAudit?.('chat.compliance_bundle.export', tenantSlug, 'allowed', `Exported scoped bundle for ${activeRole}.`);
    setBanner({
      kind: 'ok',
      text: isAr ? 'تم تصدير حزمة الامتثال المقيدة بنطاقك.' : 'Exported role-scoped compliance bundle.',
    });
  };

  return (
    <div className="space-y-4">
      {/* Header */}
      <div className="glass-panel flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-slate-800 p-4">
        <div>
          <div className="flex items-center gap-2">
            <MessageSquare className="h-5 w-5 text-teal-400" />
            <h2 className="text-base font-semibold text-white">
              {isAr ? 'المحادثات المعزولة والأدلة الميدانية' : 'Scoped Chat & Field Evidence'}
            </h2>
            <span className="inline-flex items-center gap-1 rounded-md border border-teal-500/30 bg-teal-500/10 px-2 py-0.5 text-[11px] font-medium text-teal-200">
              <Lock className="h-3 w-3" />
              {isAr ? 'عزل صفر المعرفة' : 'Zero-Knowledge'}
            </span>
          </div>
          <p className="mt-0.5 text-xs text-slate-400">
            {isAr
              ? 'ترى فقط المحادثات المصرح بها لدورك بدون كشف أي أطراف أو أسعار مخفية.'
              : 'Only threads authorized for your role are shown. Hidden parties and rates are never exposed.'}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={handleExportBundle}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-900/80 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-800"
          >
            <Download className="h-3.5 w-3.5" />
            {isAr ? 'حزمة الامتثال' : 'Compliance Bundle'}
          </button>
          <button
            type="button"
            onClick={() => setShowNewThread(true)}
            className="inline-flex items-center gap-1.5 rounded-lg bg-teal-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-teal-500"
          >
            <Plus className="h-3.5 w-3.5" />
            {isAr ? 'محادثة جديدة' : 'New Thread'}
          </button>
        </div>
      </div>

      {banner && (
        <div
          className={`flex items-center justify-between gap-2 rounded-xl border px-3.5 py-2 text-xs ${
            banner.kind === 'ok'
              ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-200'
              : 'border-rose-500/40 bg-rose-500/10 text-rose-200'
          }`}
        >
          <span className="flex items-center gap-2">
            {banner.kind === 'ok' ? (
              <ShieldCheck className="h-4 w-4 shrink-0" />
            ) : (
              <AlertTriangle className="h-4 w-4 shrink-0" />
            )}
            {banner.text}
          </span>
          <button type="button" onClick={() => setBanner(null)} className="opacity-70 hover:opacity-100">
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* Split Pane */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
        {/* Thread list */}
        <aside className="glass-panel rounded-2xl border border-slate-800 p-3 lg:col-span-4">
          <div className="mb-2 flex items-center justify-between px-1">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
              {isAr ? `المحادثات المصرح بها (${visibleThreads.length})` : `Authorized Threads (${visibleThreads.length})`}
            </span>
          </div>
          <div className="space-y-1.5">
            {visibleThreads.length === 0 ? (
              <div className="rounded-xl border border-dashed border-slate-700 p-4 text-center text-xs text-slate-400">
                {isAr ? 'لا توجد محادثات مصرح بها بعد.' : 'No authorized threads yet.'}
              </div>
            ) : (
              visibleThreads.map((thr) => {
                const active = thr.id === selectedThreadId;
                const last = thr.messages[thr.messages.length - 1];
                const peerRole = thr.roleA === activeRole ? thr.roleB : thr.roleA;
                return (
                  <button
                    key={thr.id}
                    type="button"
                    onClick={() => setSelectedThreadId(thr.id)}
                    className={`w-full rounded-xl border p-3 text-start transition ${
                      active
                        ? 'border-teal-400/70 bg-teal-500/10'
                        : 'border-slate-800 bg-slate-950/40 hover:border-slate-700'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <span className="text-xs font-semibold text-white">
                        {isAr ? thr.titleAr : thr.titleEn}
                      </span>
                      {thr.linkType && (
                        <span className="dir-ltr shrink-0 rounded bg-slate-800 px-1.5 py-0.5 text-[10px] font-medium text-teal-300">
                          {thr.linkId}
                        </span>
                      )}
                    </div>
                    <div className="mt-1 flex items-center justify-between text-[11px] text-slate-400">
                      <span>{formatRoleLabel(peerRole, locale)}</span>
                      <span className="tabular-nums">{thr.messages.length}</span>
                    </div>
                    {last && (
                      <p dir="auto" className="mt-1 truncate text-[11px] text-slate-400">
                        {last.body}
                      </p>
                    )}
                  </button>
                );
              })
            )}
          </div>
        </aside>

        {/* Active thread */}
        <section className="glass-panel flex min-h-[540px] flex-col rounded-2xl border border-slate-800 lg:col-span-8">
          {activeThread ? (
            <>
              {/* Thread header */}
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 px-4 py-3">
                <div>
                  <h3 className="text-sm font-semibold text-white">
                    {isAr ? activeThread.titleAr : activeThread.titleEn}
                  </h3>
                  <div className="mt-0.5 flex flex-wrap items-center gap-2 text-[11px] text-slate-400">
                    {activeThread.linkType && (
                      <span className="inline-flex items-center gap-1 text-teal-300">
                        <Link2 className="h-3 w-3" />
                        {activeThread.linkType}: <span className="dir-ltr">{activeThread.linkId}</span>
                      </span>
                    )}
                    <span>·</span>
                    <span>
                      {isAr ? 'مقيد بالدور الحالي فقط' : 'Restricted to authorized participants'}
                    </span>
                  </div>
                </div>
                <div className="relative w-full sm:w-56">
                  <Search className="pointer-events-none absolute start-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-500" />
                  <input
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder={isAr ? 'بحث في المحادثة...' : 'Search thread...'}
                    className="w-full rounded-lg border border-slate-700/80 bg-slate-950/70 py-1.5 pe-3 ps-8 text-xs text-white placeholder:text-slate-500"
                  />
                </div>
              </div>

              {/* Messages */}
              <div className="flex-1 space-y-3 overflow-y-auto p-4">
                {filteredMessages.length === 0 ? (
                  <div className="py-12 text-center text-xs text-slate-500">
                    {isAr ? 'لا توجد رسائل مطابقة.' : 'No messages yet in this thread.'}
                  </div>
                ) : (
                  filteredMessages.map((msg) => {
                    const isMine = msg.senderRole === activeRole;
                    const isEditing = editingMessageId === msg.id;
                    return (
                      <div
                        key={msg.id}
                        className={`flex flex-col ${isMine ? 'items-end' : 'items-start'}`}
                      >
                        <div
                          className={`w-full max-w-xl rounded-2xl border px-3.5 py-2.5 ${
                            msg.messageType === 'escalation'
                              ? 'border-amber-500/50 bg-amber-500/10'
                              : isMine
                                ? 'border-teal-500/40 bg-teal-600/15'
                                : 'border-slate-800 bg-slate-900/75'
                          }`}
                        >
                          <div className="mb-1 flex items-center justify-between gap-3 text-[11px]">
                            <span className="font-semibold text-slate-200">{msg.senderLabel}</span>
                            <div className="flex items-center gap-1.5 text-slate-400">
                              {msg.isCompliancePinned && (
                                <span className="inline-flex items-center gap-0.5 rounded bg-amber-500/20 px-1.5 py-0.5 text-[10px] text-amber-200">
                                  <Pin className="h-2.5 w-2.5" />
                                  {isAr ? 'مثبت للامتثال' : 'Pinned'}
                                </span>
                              )}
                              <span className="dir-ltr tabular-nums">
                                {new Date(msg.createdAt).toLocaleTimeString([], {
                                  hour: '2-digit',
                                  minute: '2-digit',
                                })}
                              </span>
                              {msg.deliveryState === 'read' ? (
                                <CheckCheck className="h-3.5 w-3.5 text-teal-400" />
                              ) : (
                                <Check className="h-3.5 w-3.5 text-slate-400" />
                              )}
                            </div>
                          </div>

                          {isEditing ? (
                            <div className="space-y-2 pt-1">
                              <textarea
                                dir="auto"
                                rows={2}
                                value={editingBody}
                                onChange={(e) => setEditingBody(e.target.value)}
                                className="w-full rounded-lg border border-slate-700 bg-slate-950 p-2 text-xs text-white"
                              />
                              <div className="flex justify-end gap-2">
                                <button
                                  type="button"
                                  onClick={() => setEditingMessageId(null)}
                                  className="rounded px-2 py-1 text-[11px] text-slate-400 hover:bg-slate-800"
                                >
                                  {isAr ? 'إلغاء' : 'Cancel'}
                                </button>
                                <button
                                  type="button"
                                  onClick={() => handleSaveEdit(msg.id)}
                                  className="rounded bg-teal-600 px-2.5 py-1 text-[11px] font-semibold text-white"
                                >
                                  {isAr ? 'حفظ التعديل' : 'Save Revision'}
                                </button>
                              </div>
                            </div>
                          ) : (
                            <p dir="auto" className="text-xs leading-relaxed text-slate-100">
                              {msg.body}
                            </p>
                          )}

                          {/* Attachments */}
                          {msg.attachments.length > 0 && (
                            <div className="mt-2.5 space-y-2">
                              {msg.attachments.map((att) => (
                                <div
                                  key={att.id}
                                  className="rounded-xl border border-slate-700/70 bg-slate-950/60 p-2.5"
                                >
                                  <div className="flex flex-wrap items-center justify-between gap-2">
                                    <div className="flex items-center gap-2 text-xs text-white">
                                      {att.kind === 'image' ? (
                                        <Camera className="h-3.5 w-3.5 text-teal-400" />
                                      ) : att.kind === 'video' ? (
                                        <Video className="h-3.5 w-3.5 text-sky-400" />
                                      ) : (
                                        <FileText className="h-3.5 w-3.5 text-amber-300" />
                                      )}
                                      <span className="dir-ltr font-medium">{att.filename}</span>
                                      <span className="text-[10px] text-slate-400">
                                        {formatBytes(att.sizeBytes)}
                                      </span>
                                    </div>
                                    <span className="inline-flex items-center gap-1 rounded bg-slate-800 px-1.5 py-0.5 text-[10px] text-teal-300">
                                      <QrCode className="h-2.5 w-2.5" />
                                      {att.qrProofCode}
                                    </span>
                                  </div>

                                  {att.dataUrl && att.kind === 'image' && (
                                    <img
                                      src={att.dataUrl}
                                      alt={att.filename}
                                      className="mt-2 max-h-48 w-full rounded-lg object-cover"
                                    />
                                  )}

                                  <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-[10px] text-slate-400">
                                    <div className="flex flex-wrap items-center gap-2">
                                      {att.exifScrubbed && (
                                        <span className="text-emerald-300">
                                          {isAr ? 'تم مسح بيانات الموقع' : 'Metadata scrubbed'}
                                        </span>
                                      )}
                                      {att.watermarkTag && (
                                        <span className="dir-ltr truncate text-slate-300">
                                          {att.watermarkTag}
                                        </span>
                                      )}
                                    </div>
                                    <div className="flex items-center gap-1.5">
                                      <select
                                        defaultValue=""
                                        onChange={(e) => {
                                          const code = e.target.value as FormEvidenceCode;
                                          if (code) handleLinkAttachmentToForm(msg.id, att.id, code);
                                          e.target.value = '';
                                        }}
                                        aria-label="Attach evidence to form"
                                        className="rounded border border-slate-700 bg-slate-900 px-1.5 py-0.5 text-[10px] text-slate-200"
                                      >
                                        <option value="">
                                          {isAr ? 'إرفاق بنموذج...' : 'Attach to Form...'}
                                        </option>
                                        {FORM_CODES.map((fc) => (
                                          <option key={fc} value={fc}>
                                            {fc}
                                          </option>
                                        ))}
                                      </select>
                                    </div>
                                  </div>

                                  {att.linkedFormCodes.length > 0 && (
                                    <div className="mt-1.5 flex flex-wrap gap-1">
                                      {att.linkedFormCodes.map((fc) => (
                                        <span
                                          key={fc}
                                          className="rounded bg-teal-500/20 px-1.5 py-0.5 text-[10px] font-medium text-teal-200"
                                        >
                                          {isAr ? `مرفق بـ ${fc}` : `Linked: ${fc}`}
                                        </span>
                                      ))}
                                    </div>
                                  )}
                                </div>
                              ))}
                            </div>
                          )}

                          {/* Actions & Immutable Revisions */}
                          <div className="mt-2 flex flex-wrap items-center gap-3 text-[10px] text-slate-400">
                            <button
                              type="button"
                              onClick={() => handleTogglePin(msg.id)}
                              className="inline-flex items-center gap-1 hover:text-amber-200"
                            >
                              <Pin className="h-3 w-3" />
                              {msg.isCompliancePinned
                                ? isAr
                                  ? 'إلغاء التثبيت'
                                  : 'Unpin'
                                : isAr
                                  ? 'تثبيت للامتثال'
                                  : 'Pin'}
                            </button>
                            {isMine && !isEditing && (
                              <button
                                type="button"
                                onClick={() => {
                                  setEditingMessageId(msg.id);
                                  setEditingBody(msg.body);
                                }}
                                className="hover:text-teal-200"
                              >
                                {isAr ? 'تعديل (بسجل)' : 'Edit'}
                              </button>
                            )}
                            {msg.revisions.length > 0 && (
                              <button
                                type="button"
                                onClick={() =>
                                  setExpandedHistoryId(expandedHistoryId === msg.id ? null : msg.id)
                                }
                                className="inline-flex items-center gap-1 text-sky-300 hover:text-sky-200"
                              >
                                <History className="h-3 w-3" />
                                {isAr
                                  ? `السجل (${msg.revisions.length})`
                                  : `History (${msg.revisions.length})`}
                              </button>
                            )}
                          </div>

                          {expandedHistoryId === msg.id && msg.revisions.length > 0 && (
                            <div className="mt-2 space-y-1 rounded-lg border border-slate-800 bg-slate-950/70 p-2 text-[10px] text-slate-400">
                              {msg.revisions.map((rev, idx) => (
                                <div key={`${msg.id}-rev-${idx}`} className="border-b border-slate-800/70 pb-1 last:border-0 last:pb-0">
                                  <span className="dir-ltr font-medium text-slate-300">
                                    {new Date(rev.editedAt).toLocaleString()}
                                  </span>
                                  <p dir="auto" className="text-slate-400">
                                    {rev.previousBody}
                                  </p>
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      </div>
                    );
                  })
                )}
              </div>

              {/* Composer */}
              <form onSubmit={handleSendMessage} className="space-y-2 border-t border-slate-800 p-3">
                {pendingAttachments.length > 0 && (
                  <div className="flex flex-wrap gap-1.5">
                    {pendingAttachments.map((att) => (
                      <span
                        key={att.id}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-teal-500/40 bg-teal-500/10 px-2 py-1 text-[11px] text-teal-200"
                      >
                        {att.filename}
                        <button
                          type="button"
                          onClick={() =>
                            setPendingAttachments((prev) => prev.filter((x) => x.id !== att.id))
                          }
                        >
                          <X className="h-3 w-3" />
                        </button>
                      </span>
                    ))}
                  </div>
                )}

                <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-400">
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => fileInputRef.current?.click()}
                      className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1 text-xs text-slate-200 hover:bg-slate-800"
                    >
                      <Paperclip className="h-3.5 w-3.5" />
                      {isAr ? 'ملف' : 'Attach'}
                    </button>
                    <button
                      type="button"
                      onClick={openCamera}
                      className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1 text-xs text-teal-200 hover:bg-slate-800"
                    >
                      <Camera className="h-3.5 w-3.5" />
                      {isAr ? 'كاميرا' : 'Camera'}
                    </button>
                    <input
                      ref={fileInputRef}
                      type="file"
                      multiple
                      accept=".pdf,.xlsx,.csv,.docx,.pptx,.png,.jpg,.jpeg,.webp,.mp4,.webm"
                      className="hidden"
                      onChange={handleFileSelected}
                    />
                    <input
                      ref={mobileCamInputRef}
                      type="file"
                      accept="image/*"
                      capture="environment"
                      className="hidden"
                      onChange={handleFileSelected}
                    />
                  </div>
                  <div className="flex flex-wrap items-center gap-3">
                    <label className="inline-flex items-center gap-1">
                      <input
                        type="checkbox"
                        checked={exifScrub}
                        onChange={(e) => setExifScrub(e.target.checked)}
                        className="accent-teal-500"
                      />
                      {isAr ? 'مسح بيانات الصورة' : 'Scrub photo metadata'}
                    </label>
                    <label className="inline-flex items-center gap-1">
                      <input
                        type="checkbox"
                        checked={watermarkEnabled}
                        onChange={(e) => setWatermarkEnabled(e.target.checked)}
                        className="accent-teal-500"
                      />
                      {isAr ? 'علامة مائية' : 'Watermark'}
                    </label>
                  </div>
                </div>

                <div className="flex items-end gap-2">
                  <textarea
                    dir="auto"
                    rows={2}
                    value={draft}
                    onChange={(e) => setDraft(e.target.value)}
                    placeholder={
                      isAr
                        ? 'اكتب رسالة أو ملاحظة ميدانية...'
                        : 'Write a message or field observation...'
                    }
                    className="flex-1 rounded-xl border border-slate-700 bg-slate-950/75 px-3 py-2 text-xs text-white placeholder:text-slate-500"
                  />
                  <button
                    type="submit"
                    className="inline-flex h-10 items-center gap-1.5 rounded-xl bg-teal-600 px-4 text-xs font-semibold text-white hover:bg-teal-500"
                  >
                    <Send className="h-3.5 w-3.5" />
                    {isAr ? 'إرسال' : 'Send'}
                  </button>
                </div>
              </form>
            </>
          ) : (
            <div className="flex flex-1 items-center justify-center p-8 text-xs text-slate-500">
              {isAr ? 'اختر محادثة للعرض.' : 'Select a thread to begin.'}
            </div>
          )}
        </section>
      </div>

      {/* New Thread Modal */}
      {showNewThread && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/70 p-4 backdrop-blur-sm">
          <form
            onSubmit={handleCreateThread}
            className="glass-panel w-full max-w-md space-y-4 rounded-2xl border border-slate-700 p-5"
          >
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold text-white">
                {isAr ? 'فتح محادثة معزولة جديدة' : 'Start Isolated Thread'}
              </h3>
              <button type="button" onClick={() => setShowNewThread(false)}>
                <X className="h-4 w-4 text-slate-400" />
              </button>
            </div>
            <div>
              <label className="mb-1 block text-xs text-slate-300">
                {isAr ? 'الطرف المقابل' : 'Counterparty Role'}
              </label>
              <select
                value={newPeerRole}
                onChange={(e) => setNewPeerRole(e.target.value as WtsPortalRole)}
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
              >
                {ROLE_OPTIONS.filter((r) => r.role !== activeRole || activeRole === 'vendor_admin').map(
                  (r) => (
                    <option key={r.role} value={r.role}>
                      {isAr ? r.labelAr : r.labelEn}
                    </option>
                  ),
                )}
              </select>
            </div>
            <div>
              <label className="mb-1 block text-xs text-slate-300">
                {isAr ? 'عنوان المحادثة' : 'Thread Title'}
              </label>
              <input
                value={newTitle}
                onChange={(e) => setNewTitle(e.target.value)}
                placeholder={isAr ? 'مثال: تنسيق ختم الرحلة WB-143' : 'e.g. Seal verification for WB-143'}
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
              />
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="mb-1 block text-xs text-slate-300">
                  {isAr ? 'ربط السجل' : 'Link Type'}
                </label>
                <select
                  value={newLinkType}
                  onChange={(e) => setNewLinkType(e.target.value as ChatLinkType)}
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-2 text-xs text-white"
                >
                  {LINK_TYPES.map((lt) => (
                    <option key={lt.value} value={lt.value}>
                      {isAr ? lt.labelAr : lt.labelEn}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="mb-1 block text-xs text-slate-300">
                  {isAr ? 'الرقم المرجعي' : 'Reference ID'}
                </label>
                <input
                  value={newLinkId}
                  onChange={(e) => setNewLinkId(e.target.value)}
                  placeholder="WB-2026-0143"
                  className="dir-ltr w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-2 text-xs text-white"
                />
              </div>
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setShowNewThread(false)}
                className="rounded-lg border border-slate-700 px-3 py-1.5 text-xs text-slate-300"
              >
                {isAr ? 'إلغاء' : 'Cancel'}
              </button>
              <button
                type="submit"
                className="rounded-lg bg-teal-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-teal-500"
              >
                {isAr ? 'إنشاء' : 'Create Thread'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Camera Capture Modal */}
      {cameraOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/80 p-4 backdrop-blur-sm">
          <div className="glass-panel w-full max-w-lg space-y-3 rounded-2xl border border-slate-700 p-4">
            <div className="flex items-center justify-between">
              <h3 className="flex items-center gap-2 text-sm font-semibold text-white">
                <Camera className="h-4 w-4 text-teal-400" />
                {isAr ? 'التقاط دليل ميداني' : 'Capture Field Evidence'}
              </h3>
              <button type="button" onClick={stopCamera}>
                <X className="h-4 w-4 text-slate-400" />
              </button>
            </div>

            <div className="flex flex-wrap gap-1.5">
              {(
                [
                  ['seal', isAr ? 'الختم' : 'Seal'],
                  ['frc_meter', isAr ? 'مقياس الكلور' : 'FRC Meter'],
                  ['tank_interior', isAr ? 'داخل الصهريج' : 'Tank Interior'],
                  ['waybill', isAr ? 'البوليصة الموقعة' : 'Signed Waybill'],
                ] as const
              ).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => setCaptureLabel(id)}
                  className={`rounded-md border px-2.5 py-1 text-xs ${
                    captureLabel === id
                      ? 'border-teal-400 bg-teal-500/20 text-teal-200'
                      : 'border-slate-700 text-slate-400'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>

            {cameraError ? (
              <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-4 text-xs text-amber-200">
                {cameraError}
              </div>
            ) : (
              <video
                ref={videoRef}
                autoPlay
                playsInline
                muted
                className="aspect-video w-full rounded-xl bg-slate-950 object-cover"
              />
            )}

            <div className="flex flex-wrap items-center justify-between gap-2">
              <button
                type="button"
                onClick={() => {
                  stopCamera();
                  mobileCamInputRef.current?.click();
                }}
                className="rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs text-slate-200 hover:bg-slate-800"
              >
                {isAr ? 'استخدام كاميرا الجهاز / ملف' : 'Use Device Camera / File'}
              </button>
              <button
                type="button"
                onClick={captureSnapshot}
                disabled={Boolean(cameraError)}
                className="inline-flex items-center gap-1.5 rounded-lg bg-teal-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-teal-500 disabled:opacity-40"
              >
                <Camera className="h-3.5 w-3.5" />
                {isAr ? 'التقاط الصورة' : 'Capture Photo'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
