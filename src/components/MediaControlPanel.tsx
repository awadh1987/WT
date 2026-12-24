import React, { useMemo, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  Download,
  Eye,
  EyeOff,
  FileUp,
  Image as ImageIcon,
  Plus,
  Trash2,
  Upload,
} from 'lucide-react';
import { useI18n } from '../i18n/I18nContext';
import {
  ALLOWED_MOTION_MODES,
  MediaAsset,
  MediaSurface,
  MediaTargetRole,
  MotionMode,
  exportThemeSlideManifest,
  parsePptxBytes,
  sanitizeCtaUrl,
  sanitizePlainText,
  validateAndImportManifest,
  validateClientMediaFile,
} from '../utils/mediaAndSlides';
import { MotionSlideDeck } from './MotionSlideDeck';
import type { WtsPortalRole } from '../types/erp';

interface MediaControlPanelProps {
  scope: 'apex' | 'vendor';
  tenantSlug: string;
  actorRole: WtsPortalRole | 'super_admin';
  assets: MediaAsset[];
  onChangeAssets: (next: MediaAsset[]) => void;
  onAudit?: (action: string, resourceId: string, outcome: 'allowed' | 'denied', reason: string) => void;
}

export const MediaControlPanel: React.FC<MediaControlPanelProps> = ({
  scope,
  tenantSlug,
  actorRole,
  assets,
  onChangeAssets,
  onAudit,
}) => {
  const { locale } = useI18n();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const manifestInputRef = useRef<HTMLInputElement | null>(null);

  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [infoMsg, setInfoMsg] = useState<string | null>(null);
  const [quarantineList, setQuarantineList] = useState<string[]>([]);
  const [editingId, setEditingId] = useState<string | null>(null);

  const [draft, setDraft] = useState<{
    titleEn: string;
    titleAr: string;
    captionEn: string;
    captionAr: string;
    altEn: string;
    altAr: string;
    mediaUrl: string;
    ctaLabelEn: string;
    ctaLabelAr: string;
    ctaUrl: string;
    motionMode: MotionMode;
    durationSec: number;
    targetRole: MediaTargetRole;
    surface: MediaSurface;
  }>({
    titleEn: '',
    titleAr: '',
    captionEn: '',
    captionAr: '',
    altEn: '',
    altAr: '',
    mediaUrl: '',
    ctaLabelEn: '',
    ctaLabelAr: '',
    ctaUrl: '',
    motionMode: 'panoramic_ken_burns',
    durationSec: 7,
    targetRole: 'all',
    surface: scope === 'apex' ? 'apex_hero' : 'vendor_home',
  });

  const canManage = useMemo(() => {
    if (scope === 'apex') return actorRole === 'super_admin';
    return actorRole === 'vendor_admin';
  }, [scope, actorRole]);

  const sortedAssets = useMemo(
    () =>
      assets
        .filter((a) => a.scope === scope && (scope === 'apex' || a.ownerTenantSlug === tenantSlug))
        .sort((a, b) => a.sortOrder - b.sortOrder),
    [assets, scope, tenantSlug],
  );

  const handleSaveDraft = (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    setInfoMsg(null);
    if (!canManage) {
      onAudit?.('media.upsert', editingId || 'new', 'denied', 'Insufficient role scope for media mutation.');
      setErrorMsg(locale === 'ar' ? 'ليست لديك صلاحية تعديل هذه الوسائط.' : 'You are not authorized to edit this media scope.');
      return;
    }

    const mediaCheck = sanitizeCtaUrl(draft.mediaUrl);
    const ctaCheck = sanitizeCtaUrl(draft.ctaUrl);
    if (!mediaCheck.ok || !ctaCheck.ok) {
      setErrorMsg(mediaCheck.reason || ctaCheck.reason || 'Unsafe URL rejected.');
      return;
    }

    const cleanTitleEn = sanitizePlainText(draft.titleEn, 180);
    if (!cleanTitleEn) {
      setErrorMsg(locale === 'ar' ? 'العنوان بالإنجليزية مطلوب.' : 'Title (EN) is required.');
      return;
    }

    const now = new Date().toISOString();
    if (editingId) {
      const next = assets.map((a) =>
        a.id === editingId
          ? {
              ...a,
              surface: draft.surface,
              targetRole: draft.targetRole,
              titleEn: cleanTitleEn,
              titleAr: sanitizePlainText(draft.titleAr, 180),
              captionEn: sanitizePlainText(draft.captionEn, 400),
              captionAr: sanitizePlainText(draft.captionAr, 400),
              altEn: sanitizePlainText(draft.altEn, 240) || cleanTitleEn,
              altAr: sanitizePlainText(draft.altAr, 240),
              mediaUrl: mediaCheck.url,
              ctaLabelEn: sanitizePlainText(draft.ctaLabelEn, 80),
              ctaLabelAr: sanitizePlainText(draft.ctaLabelAr, 80),
              ctaUrl: ctaCheck.url,
              motionMode: draft.motionMode,
              durationSec: Math.max(2, Math.min(60, draft.durationSec)),
              updatedAt: now,
            }
          : a,
      );
      onChangeAssets(next);
      onAudit?.('media.update', editingId, 'allowed', `Updated ${scope} media slide.`);
      setEditingId(null);
      setInfoMsg(locale === 'ar' ? 'تم تحديث الشريحة بنجاح.' : 'Slide updated.');
    } else {
      const id = `${scope}-${tenantSlug}-${Date.now()}`;
      const newAsset: MediaAsset = {
        id,
        scope,
        ownerTenantSlug: scope === 'apex' ? 'apex' : tenantSlug,
        surface: draft.surface,
        mediaType: 'image',
        targetRole: draft.targetRole,
        titleEn: cleanTitleEn,
        titleAr: sanitizePlainText(draft.titleAr, 180),
        captionEn: sanitizePlainText(draft.captionEn, 400),
        captionAr: sanitizePlainText(draft.captionAr, 400),
        altEn: sanitizePlainText(draft.altEn, 240) || cleanTitleEn,
        altAr: sanitizePlainText(draft.altAr, 240),
        mediaUrl: mediaCheck.url,
        backdropGradient: 'linear-gradient(125deg, #0b1120 0%, var(--brand-primary) 55%, #0f766e 100%)',
        ctaLabelEn: sanitizePlainText(draft.ctaLabelEn, 80),
        ctaLabelAr: sanitizePlainText(draft.ctaLabelAr, 80),
        ctaUrl: ctaCheck.url,
        motionMode: draft.motionMode,
        durationSec: Math.max(2, Math.min(60, draft.durationSec)),
        sortOrder: sortedAssets.length,
        published: true,
        slides: [],
        updatedAt: now,
      };
      onChangeAssets([...assets, newAsset]);
      onAudit?.('media.create', id, 'allowed', `Created ${scope} media slide.`);
      setInfoMsg(locale === 'ar' ? 'تمت إضافة الشريحة ونشرها.' : 'Slide added and published.');
    }

    setDraft((d) => ({
      ...d,
      titleEn: '',
      titleAr: '',
      captionEn: '',
      captionAr: '',
      altEn: '',
      altAr: '',
      mediaUrl: '',
      ctaLabelEn: '',
      ctaLabelAr: '',
      ctaUrl: '',
    }));
  };

  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file || !canManage) return;
    setErrorMsg(null);
    setInfoMsg(null);

    const preview =
      file.name.toLowerCase().endsWith('.svg') || file.type === 'image/svg+xml'
        ? await file.text().catch(() => '')
        : undefined;

    const validation = validateClientMediaFile({
      name: file.name,
      type: file.type,
      size: file.size,
      textPreview: preview,
    });
    if (!validation.ok || !validation.mediaType) {
      setErrorMsg(validation.error || 'File rejected.');
      onAudit?.('media.upload_rejected', file.name, 'denied', validation.error || 'Unsafe upload.');
      return;
    }

    if (validation.mediaType === 'pptx') {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const parsed = await parsePptxBytes(bytes);
      if (!parsed.ok) {
        setErrorMsg(parsed.error || 'Failed to safely parse PPTX.');
        onAudit?.('media.pptx_rejected', file.name, 'denied', parsed.error || 'Unsafe PPTX.');
        return;
      }
      const id = `${scope}-pptx-${Date.now()}`;
      const deckAsset: MediaAsset = {
        id,
        scope,
        ownerTenantSlug: scope === 'apex' ? 'apex' : tenantSlug,
        surface: scope === 'apex' ? 'apex_hero' : 'vendor_home',
        mediaType: 'pptx',
        targetRole: 'all',
        titleEn: sanitizePlainText(file.name.replace(/\.pptx$/i, ''), 120) || 'Imported Deck',
        titleAr: '',
        captionEn: `${parsed.slides.length} slide(s) safely parsed with ${parsed.mediaCount} image asset(s).`,
        captionAr: `تم تحليل ${parsed.slides.length} شريحة بأمان.`,
        altEn: 'Imported PowerPoint presentation',
        altAr: 'عرض تقديمي مستورد',
        mediaUrl: '',
        backdropGradient: 'linear-gradient(125deg, #0b1120 0%, #1e3a5f 55%, #0f766e 100%)',
        ctaLabelEn: '',
        ctaLabelAr: '',
        ctaUrl: '',
        motionMode: 'deck_presenter',
        durationSec: 8,
        sortOrder: sortedAssets.length,
        published: true,
        slides: parsed.slides,
        updatedAt: new Date().toISOString(),
      };
      onChangeAssets([...assets, deckAsset]);
      onAudit?.('media.pptx_import', id, 'allowed', `Imported safe PPTX (${parsed.slides.length} slides).`);
      setInfoMsg(
        locale === 'ar'
          ? `تم استيراد العرض التقديمي بأمان (${parsed.slides.length} شرائح).`
          : `Safely parsed .pptx deck (${parsed.slides.length} slides, ${parsed.mediaCount} media assets).`,
      );
      return;
    }

    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = typeof reader.result === 'string' ? reader.result : '';
      const id = `${scope}-upl-${Date.now()}`;
      const newAsset: MediaAsset = {
        id,
        scope,
        ownerTenantSlug: scope === 'apex' ? 'apex' : tenantSlug,
        surface: scope === 'apex' ? 'apex_hero' : 'vendor_home',
        mediaType: validation.mediaType!,
        targetRole: 'all',
        titleEn: sanitizePlainText(file.name, 120),
        titleAr: '',
        captionEn: '',
        captionAr: '',
        altEn: sanitizePlainText(file.name, 120),
        altAr: '',
        mediaUrl: dataUrl,
        backdropGradient: 'linear-gradient(125deg, #0b1120 0%, #0f766e 100%)',
        ctaLabelEn: '',
        ctaLabelAr: '',
        ctaUrl: '',
        motionMode: 'panoramic_ken_burns',
        durationSec: 7,
        sortOrder: sortedAssets.length,
        published: true,
        slides: [],
        updatedAt: new Date().toISOString(),
      };
      onChangeAssets([...assets, newAsset]);
      onAudit?.('media.upload', id, 'allowed', `Uploaded validated ${validation.mediaType} asset.`);
      setInfoMsg(locale === 'ar' ? 'تم رفع الملف والتحقق منه.' : 'Media uploaded and validated.');
    };
    reader.readAsDataURL(file);
  };

  const handleTogglePublish = (id: string) => {
    const next = assets.map((a) => (a.id === id ? { ...a, published: !a.published } : a));
    onChangeAssets(next);
    onAudit?.('media.toggle_publish', id, 'allowed', 'Toggled media publish state.');
  };

  const handleMove = (id: string, dir: -1 | 1) => {
    const idx = sortedAssets.findIndex((a) => a.id === id);
    const swapIdx = idx + dir;
    if (idx < 0 || swapIdx < 0 || swapIdx >= sortedAssets.length) return;
    const reordered = [...sortedAssets];
    const [item] = reordered.splice(idx, 1);
    reordered.splice(swapIdx, 0, item);
    const orderMap = new Map(reordered.map((a, i) => [a.id, i]));
    onChangeAssets(assets.map((a) => (orderMap.has(a.id) ? { ...a, sortOrder: orderMap.get(a.id)! } : a)));
    onAudit?.('media.reorder', id, 'allowed', 'Reordered slides.');
  };

  const handleDelete = (id: string) => {
    onChangeAssets(assets.filter((a) => a.id !== id));
    onAudit?.('media.delete', id, 'allowed', 'Deleted media slide.');
  };

  const handleExportManifest = () => {
    const manifest = exportThemeSlideManifest({ tenantSlug, assets: sortedAssets });
    const blob = new Blob([JSON.stringify(manifest, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${tenantSlug}-slide-manifest.json`;
    a.click();
    URL.revokeObjectURL(url);
    onAudit?.('media.manifest_export', tenantSlug, 'allowed', 'Exported slide manifest JSON.');
  };

  const handleImportManifest = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    const raw = await file.text();
    const res = validateAndImportManifest(raw, tenantSlug);
    setQuarantineList(res.quarantined);
    if (!res.ok) {
      setErrorMsg(res.quarantined[0] || 'Malformed manifest.');
      onAudit?.('media.manifest_import', file.name, 'denied', 'Malformed manifest rejected.');
      return;
    }
    if (res.assets.length > 0) {
      const offset = sortedAssets.length;
      const appended = res.assets.map((a, i) => ({ ...a, sortOrder: offset + i }));
      onChangeAssets([...assets, ...appended]);
      setInfoMsg(
        locale === 'ar'
          ? `تم استيراد ${appended.length} شريحة (مسودة) وعزل ${res.quarantined.length} عناصر.`
          : `Imported ${appended.length} slide(s) as draft; quarantined ${res.quarantined.length} invalid item(s).`,
      );
      onAudit?.('media.manifest_import', tenantSlug, 'allowed', `Imported ${appended.length} slides (quarantined=${res.quarantined.length}).`);
    }
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-lg font-semibold text-white">
            {scope === 'apex'
              ? locale === 'ar'
                ? 'لوحة وسائط المنصة الرئيسية'
                : 'Platform Apex Media Control'
              : locale === 'ar'
                ? 'لوحة وسائط وشرائح المزوّد'
                : 'Vendor Media & Motion Slides'}
          </h3>
          <p className="text-xs text-slate-400">
            {locale === 'ar'
              ? 'ارفع صوراً أو فيديو أو ملفات PowerPoint (.pptx) بأمان مع حظر ملفات SVG والماكرو الضارة.'
              : 'Manage panoramic slides, banners, and safely parsed .pptx decks. Raw SVG, macros, and scripts are blocked.'}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <input
            ref={fileInputRef}
            type="file"
            accept=".png,.jpg,.jpeg,.webp,.gif,.mp4,.webm,.pptx"
            onChange={handleFileUpload}
            className="hidden"
          />
          <input
            ref={manifestInputRef}
            type="file"
            accept=".json,application/json"
            onChange={handleImportManifest}
            className="hidden"
          />
          <button
            type="button"
            disabled={!canManage}
            onClick={() => fileInputRef.current?.click()}
            className="inline-flex items-center gap-1.5 rounded-lg bg-teal-600 px-3 py-1.5 text-xs font-semibold text-white transition hover:bg-teal-500 disabled:opacity-40"
          >
            <Upload className="h-3.5 w-3.5" />
            {locale === 'ar' ? 'رفع صورة / فيديو / PPTX' : 'Upload Media / PPTX'}
          </button>
          <button
            type="button"
            onClick={handleExportManifest}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs text-slate-200 transition hover:bg-slate-800"
          >
            <Download className="h-3.5 w-3.5" />
            {locale === 'ar' ? 'تصدير JSON' : 'Export JSON'}
          </button>
          <button
            type="button"
            disabled={!canManage}
            onClick={() => manifestInputRef.current?.click()}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs text-slate-200 transition hover:bg-slate-800 disabled:opacity-40"
          >
            <FileUp className="h-3.5 w-3.5" />
            {locale === 'ar' ? 'استيراد JSON' : 'Import JSON'}
          </button>
        </div>
      </div>

      {errorMsg && (
        <div className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
          {errorMsg}
        </div>
      )}
      {infoMsg && (
        <div className="rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-200">
          {infoMsg}
        </div>
      )}
      {quarantineList.length > 0 && (
        <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
          <div className="font-semibold">
            {locale === 'ar' ? 'عناصر معزولة (Quarantine):' : 'Quarantined Manifest Items:'}
          </div>
          <ul className="mt-1 list-disc space-y-0.5 ps-5">
            {quarantineList.map((q, i) => (
              <li key={i}>{q}</li>
            ))}
          </ul>
        </div>
      )}

      {/* Live Preview Stage */}
      <MotionSlideDeck assets={sortedAssets} compact />

      {/* Editor Form */}
      <form
        onSubmit={handleSaveDraft}
        className="glass-panel grid grid-cols-1 gap-3 rounded-xl p-4 sm:grid-cols-2 lg:grid-cols-3"
      >
        <div className="sm:col-span-2 lg:col-span-3 flex items-center justify-between">
          <div className="flex items-center gap-2 text-xs font-semibold text-teal-300">
            <ImageIcon className="h-3.5 w-3.5" />
            {editingId
              ? locale === 'ar'
                ? 'تعديل الشريحة'
                : 'Edit Slide'
              : locale === 'ar'
                ? 'إضافة شريحة جديدة'
                : 'Add New Slide'}
          </div>
          {editingId && (
            <button
              type="button"
              onClick={() => setEditingId(null)}
              className="text-xs text-slate-400 hover:text-white"
            >
              {locale === 'ar' ? 'إلغاء' : 'Cancel'}
            </button>
          )}
        </div>

        <input
          value={draft.titleEn}
          onChange={(e) => setDraft({ ...draft, titleEn: e.target.value })}
          placeholder="Title (EN) *"
          className="rounded-lg border border-slate-700 bg-slate-950/70 px-3 py-2 text-xs text-white placeholder-slate-500"
        />
        <input
          value={draft.titleAr}
          onChange={(e) => setDraft({ ...draft, titleAr: e.target.value })}
          placeholder="العنوان (AR)"
          dir="rtl"
          className="rounded-lg border border-slate-700 bg-slate-950/70 px-3 py-2 text-xs text-white placeholder-slate-500"
        />
        <select
          value={draft.motionMode}
          onChange={(e) => setDraft({ ...draft, motionMode: e.target.value as MotionMode })}
          className="rounded-lg border border-slate-700 bg-slate-950/70 px-3 py-2 text-xs text-white"
        >
          {ALLOWED_MOTION_MODES.map((m) => (
            <option key={m} value={m}>
              {m.replace(/_/g, ' ')}
            </option>
          ))}
        </select>

        <input
          value={draft.captionEn}
          onChange={(e) => setDraft({ ...draft, captionEn: e.target.value })}
          placeholder="Caption (EN)"
          className="rounded-lg border border-slate-700 bg-slate-950/70 px-3 py-2 text-xs text-white placeholder-slate-500"
        />
        <input
          value={draft.captionAr}
          onChange={(e) => setDraft({ ...draft, captionAr: e.target.value })}
          placeholder="الوصف (AR)"
          dir="rtl"
          className="rounded-lg border border-slate-700 bg-slate-950/70 px-3 py-2 text-xs text-white placeholder-slate-500"
        />
        <input
          value={draft.mediaUrl}
          onChange={(e) => setDraft({ ...draft, mediaUrl: e.target.value })}
          placeholder="Image/Video URL (https://...)"
          className="dir-ltr rounded-lg border border-slate-700 bg-slate-950/70 px-3 py-2 text-xs text-white placeholder-slate-500"
        />

        <input
          value={draft.ctaLabelEn}
          onChange={(e) => setDraft({ ...draft, ctaLabelEn: e.target.value })}
          placeholder="CTA Label (EN)"
          className="rounded-lg border border-slate-700 bg-slate-950/70 px-3 py-2 text-xs text-white placeholder-slate-500"
        />
        <input
          value={draft.ctaUrl}
          onChange={(e) => setDraft({ ...draft, ctaUrl: e.target.value })}
          placeholder="CTA URL (#section or https://)"
          className="dir-ltr rounded-lg border border-slate-700 bg-slate-950/70 px-3 py-2 text-xs text-white placeholder-slate-500"
        />

        <div className="flex items-center gap-2">
          <select
            value={draft.targetRole}
            onChange={(e) => setDraft({ ...draft, targetRole: e.target.value as MediaTargetRole })}
            className="flex-1 rounded-lg border border-slate-700 bg-slate-950/70 px-2 py-2 text-xs text-white"
          >
            <option value="all">{locale === 'ar' ? 'جميع البوابات' : 'All Portals'}</option>
            <option value="vendor_admin">Vendor Admin</option>
            <option value="client_portal">Client Portal</option>
            <option value="subcontractor_portal">Subcontractor</option>
            <option value="water_source_portal">Water Source</option>
            <option value="beneficiary_portal">Beneficiary</option>
          </select>
          <input
            type="number"
            min={2}
            max={60}
            value={draft.durationSec}
            onChange={(e) => setDraft({ ...draft, durationSec: Number(e.target.value) || 6 })}
            className="tabular-nums w-16 rounded-lg border border-slate-700 bg-slate-950/70 px-2 py-2 text-xs text-white"
            title="Duration (s)"
          />
          <button
            type="submit"
            disabled={!canManage}
            className="inline-flex items-center gap-1 rounded-lg bg-sky-600 px-3 py-2 text-xs font-semibold text-white hover:bg-sky-500 disabled:opacity-40"
          >
            <Plus className="h-3.5 w-3.5" />
            {editingId ? (locale === 'ar' ? 'حفظ' : 'Save') : locale === 'ar' ? 'إضافة' : 'Add'}
          </button>
        </div>
      </form>

      {/* Asset List */}
      <div className="space-y-2">
        {sortedAssets.map((item, idx) => (
          <div
            key={item.id}
            className="glass-panel flex flex-wrap items-center justify-between gap-3 rounded-xl px-4 py-3"
          >
            <div className="min-w-0 flex-1 space-y-0.5">
              <div className="flex flex-wrap items-center gap-2">
                <span className="truncate text-sm font-medium text-white">
                  {locale === 'ar' ? item.titleAr || item.titleEn : item.titleEn}
                </span>
                <span className="rounded border border-slate-700 bg-slate-900 px-1.5 py-0.5 text-[10px] uppercase text-slate-300">
                  {item.mediaType}
                </span>
                <span className="rounded border border-slate-700 bg-slate-900 px-1.5 py-0.5 text-[10px] text-slate-400">
                  {item.targetRole}
                </span>
                <span
                  className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${
                    item.published ? 'bg-emerald-500/15 text-emerald-300' : 'bg-slate-700/60 text-slate-300'
                  }`}
                >
                  {item.published
                    ? locale === 'ar'
                      ? 'منشور'
                      : 'Published'
                    : locale === 'ar'
                      ? 'مسودة'
                      : 'Draft'}
                </span>
              </div>
              <p className="truncate text-xs text-slate-400">
                {item.motionMode.replace(/_/g, ' ')} · {item.durationSec}s
                {item.slides.length > 0 ? ` · ${item.slides.length} PPTX slides` : ''}
              </p>
            </div>

            <div className="flex items-center gap-1">
              <button
                type="button"
                disabled={!canManage || idx === 0}
                onClick={() => handleMove(item.id, -1)}
                className="rounded-md border border-slate-700 p-1.5 text-slate-300 hover:bg-slate-800 disabled:opacity-30"
                title="Move up"
              >
                <ArrowUp className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                disabled={!canManage || idx === sortedAssets.length - 1}
                onClick={() => handleMove(item.id, 1)}
                className="rounded-md border border-slate-700 p-1.5 text-slate-300 hover:bg-slate-800 disabled:opacity-30"
                title="Move down"
              >
                <ArrowDown className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                disabled={!canManage}
                onClick={() => handleTogglePublish(item.id)}
                className="rounded-md border border-slate-700 p-1.5 text-slate-300 hover:bg-slate-800 disabled:opacity-30"
                title="Toggle publish"
              >
                {item.published ? <Eye className="h-3.5 w-3.5" /> : <EyeOff className="h-3.5 w-3.5" />}
              </button>
              <button
                type="button"
                disabled={!canManage}
                onClick={() => handleDelete(item.id)}
                className="rounded-md border border-rose-500/30 p-1.5 text-rose-300 hover:bg-rose-500/15 disabled:opacity-30"
                title="Delete"
              >
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
};
