import { readZipEntries } from './excelWorkbook';
import { THEME_PRESETS, ThemePresetId, isValidHexColor } from './themeSystem';
import type { WtsPortalRole } from '../types/erp';

export type MediaSurface =
  | 'apex_hero'
  | 'vendor_home'
  | 'portal_header'
  | 'subpage_banner'
  | 'announcement';

export type MotionMode =
  | 'panoramic_ken_burns'
  | 'panoramic_scroll'
  | 'crossfade'
  | 'parallax'
  | 'deck_presenter';

export type MediaAssetType = 'image' | 'video' | 'pptx';

export type MediaTargetRole = 'all' | WtsPortalRole;

export interface MediaSlideFrame {
  index: number;
  title: string;
  bullets: string[];
  speakerNotes: string;
  thumbnailDataUrl?: string;
}

export interface MediaAsset {
  id: string;
  scope: 'apex' | 'vendor';
  ownerTenantSlug: string;
  surface: MediaSurface;
  mediaType: MediaAssetType;
  targetRole: MediaTargetRole;
  titleEn: string;
  titleAr: string;
  captionEn: string;
  captionAr: string;
  altEn: string;
  altAr: string;
  mediaUrl: string;
  /** Subtle ambient gradient fallback used when no external raster URL is set */
  backdropGradient: string;
  ctaLabelEn: string;
  ctaLabelAr: string;
  ctaUrl: string;
  motionMode: MotionMode;
  durationSec: number;
  sortOrder: number;
  published: boolean;
  slides: MediaSlideFrame[];
  internalNotes?: string;
  updatedAt: string;
}

export interface ThemeSlideManifest {
  version: '1.0';
  exportedAt: string;
  tenantSlug: string;
  theme?: {
    presetId?: ThemePresetId;
    primary?: string;
    secondary?: string;
    accent?: string;
  };
  slides: Array<{
    titleEn: string;
    titleAr: string;
    captionEn: string;
    captionAr: string;
    mediaUrl: string;
    ctaLabelEn: string;
    ctaLabelAr: string;
    ctaUrl: string;
    motionMode: MotionMode;
    durationSec: number;
    targetRole: MediaTargetRole;
    surface: MediaSurface;
  }>;
}

export const MAX_IMAGE_VIDEO_BYTES = 10 * 1024 * 1024;
export const MAX_PPTX_BYTES = 15 * 1024 * 1024;
export const ALLOWED_MOTION_MODES: MotionMode[] = [
  'panoramic_ken_burns',
  'panoramic_scroll',
  'crossfade',
  'parallax',
  'deck_presenter',
];

const BLOCKED_EXTENSIONS = new Set([
  'svg',
  'exe',
  'sh',
  'bat',
  'js',
  'mjs',
  'html',
  'htm',
  'php',
  'py',
  'pptm',
  'xlsm',
]);

const UNSAFE_SVG_PATTERN =
  /(<script\b|javascript:|vbscript:|on[a-z]+\s*=|<foreignObject\b|<!ENTITY|<!DOCTYPE|<iframe\b|<object\b|<embed\b)/i;

export function sanitizePlainText(input: string | undefined | null, maxLen = 300): string {
  if (!input) return '';
  return String(input)
    .replace(/<[^>]*>/g, '')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
    .trim()
    .slice(0, maxLen);
}

export function sanitizeCtaUrl(raw: string | undefined | null): { ok: boolean; url: string; reason?: string } {
  if (!raw || !String(raw).trim()) return { ok: true, url: '' };
  const cleaned = String(raw).trim();
  const lower = cleaned.toLowerCase();
  if (lower.startsWith('javascript:') || lower.startsWith('data:') || lower.startsWith('vbscript:')) {
    return { ok: false, url: '', reason: 'Unsafe URL scheme rejected.' };
  }
  if (!/^(https?:\/\/|\/|#)/i.test(cleaned)) {
    return { ok: false, url: '', reason: 'URL must start with https://, http://, /, or #.' };
  }
  return { ok: true, url: cleaned.slice(0, 500) };
}

export function validateClientMediaFile(params: {
  name: string;
  type: string;
  size: number;
  textPreview?: string;
}): { ok: boolean; mediaType?: MediaAssetType; error?: string } {
  const cleanName = sanitizePlainText(params.name, 160);
  const ext = cleanName.includes('.') ? cleanName.split('.').pop()!.toLowerCase() : '';
  const mime = (params.type || '').toLowerCase();

  if (mime === 'image/svg+xml' || ext === 'svg') {
    if (params.textPreview && UNSAFE_SVG_PATTERN.test(params.textPreview)) {
      return { ok: false, error: 'Unsafe SVG payload blocked (scripts, handlers, or XXE entities detected).' };
    }
    return { ok: false, error: 'Raw SVG uploads are disabled for security. Use PNG, JPEG, WebP, or GIF.' };
  }

  if (BLOCKED_EXTENSIONS.has(ext)) {
    return { ok: false, error: `File extension ".${ext}" is blocked.` };
  }

  const isPptx =
    ext === 'pptx' ||
    mime === 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
  const isImage = ['png', 'jpg', 'jpeg', 'webp', 'gif'].includes(ext) || mime.startsWith('image/');
  const isVideo = ['mp4', 'webm'].includes(ext) || mime.startsWith('video/');

  if (!isPptx && !isImage && !isVideo) {
    return { ok: false, error: `Unsupported file type: ${mime || ext || 'unknown'}.` };
  }

  if (params.size <= 0) {
    return { ok: false, error: 'File is empty.' };
  }
  const cap = isPptx ? MAX_PPTX_BYTES : MAX_IMAGE_VIDEO_BYTES;
  if (params.size > cap) {
    return { ok: false, error: `File exceeds the ${Math.round(cap / (1024 * 1024))} MB limit.` };
  }

  return { ok: true, mediaType: isPptx ? 'pptx' : isVideo ? 'video' : 'image' };
}

function bytesToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes).toString('base64');
  }
  let binary = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return btoa(binary);
}

function extractXmlTextNodes(xml: string, maxItems: number, maxLen: number): string[] {
  const out: string[] = [];
  const regex = /<a:t[^>]*>([\s\S]*?)<\/a:t>/gi;
  let m: RegExpExecArray | null;
  while ((m = regex.exec(xml)) !== null && out.length < maxItems) {
    const decoded = m[1]
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'");
    const clean = sanitizePlainText(decoded, maxLen);
    if (clean) out.push(clean);
  }
  return out;
}

/**
 * Zero-dependency, fail-closed client-side .pptx OOXML parser reusing `readZipEntries`.
 * Blocks VBA macros, path traversal, and XML external entity declarations.
 */
export async function parsePptxBytes(bytes: Uint8Array): Promise<{
  ok: boolean;
  slides: MediaSlideFrame[];
  mediaCount: number;
  error?: string;
}> {
  if (bytes.byteLength > MAX_PPTX_BYTES) {
    return { ok: false, slides: [], mediaCount: 0, error: 'PPTX archive exceeds 15 MB limit.' };
  }
  if (bytes.byteLength < 4 || bytes[0] !== 0x50 || bytes[1] !== 0x4b) {
    return { ok: false, slides: [], mediaCount: 0, error: 'Invalid PPTX zip signature.' };
  }

  let entries: Map<string, Uint8Array>;
  try {
    entries = await readZipEntries(bytes);
  } catch {
    return { ok: false, slides: [], mediaCount: 0, error: 'Unable to unpack PPTX archive.' };
  }

  const decoder = new TextDecoder('utf-8');
  const names = Array.from(entries.keys());
  for (const name of names) {
    const lower = name.toLowerCase();
    if (lower.includes('vbaproject.bin') || lower.endsWith('.bin') || lower.endsWith('.js') || lower.endsWith('.exe')) {
      return { ok: false, slides: [], mediaCount: 0, error: 'Macro-enabled or executable content inside PPTX is blocked.' };
    }
    if (lower.startsWith('/') || lower.includes('..')) {
      return { ok: false, slides: [], mediaCount: 0, error: 'Unsafe path traversal entry inside PPTX archive.' };
    }
  }

  const slidePaths = names
    .filter((n) => /^ppt\/slides\/slide\d+\.xml$/i.test(n))
    .sort((a, b) => {
      const na = parseInt(a.match(/slide(\d+)\.xml$/i)?.[1] || '0', 10);
      const nb = parseInt(b.match(/slide(\d+)\.xml$/i)?.[1] || '0', 10);
      return na - nb;
    });

  if (slidePaths.length === 0) {
    return { ok: false, slides: [], mediaCount: 0, error: 'No slides found inside PPTX archive.' };
  }

  const mediaPaths = names
    .filter((n) => /^ppt\/media\/.+\.(png|jpe?g|webp|gif)$/i.test(n))
    .sort();

  const slides: MediaSlideFrame[] = [];
  for (let i = 0; i < slidePaths.length; i++) {
    const rawXml = decoder.decode(entries.get(slidePaths[i])!);
    if (/<!DOCTYPE|<!ENTITY/i.test(rawXml)) {
      return { ok: false, slides: [], mediaCount: 0, error: 'Unsafe XML entity declaration inside PPTX slide.' };
    }
    const texts = extractXmlTextNodes(rawXml, 10, 220);
    const title = texts[0] || `Slide ${i + 1}`;
    const bullets = texts.slice(1, 8);

    const notePath = `ppt/notesSlides/notesSlide${i + 1}.xml`;
    let speakerNotes = '';
    if (entries.has(notePath)) {
      const noteXml = decoder.decode(entries.get(notePath)!);
      if (!/<!DOCTYPE|<!ENTITY/i.test(noteXml)) {
        speakerNotes = extractXmlTextNodes(noteXml, 12, 300).join(' ').slice(0, 600);
      }
    }

    let thumbnailDataUrl: string | undefined;
    if (i < mediaPaths.length) {
      const imgPath = mediaPaths[i];
      const imgBytes = entries.get(imgPath)!;
      if (imgBytes.byteLength <= 1.5 * 1024 * 1024) {
        const ext = imgPath.split('.').pop()!.toLowerCase();
        const mime = ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : `image/${ext}`;
        thumbnailDataUrl = `data:${mime};base64,${bytesToBase64(imgBytes)}`;
      }
    }

    slides.push({
      index: i + 1,
      title,
      bullets,
      speakerNotes,
      thumbnailDataUrl,
    });
  }

  return { ok: true, slides, mediaCount: mediaPaths.length };
}

export function canActorManageMedia(params: {
  actorRole: WtsPortalRole | 'super_admin' | 'anonymous';
  actorTenantSlug: string;
  targetScope: 'apex' | 'vendor';
  targetTenantSlug: string;
}): boolean {
  if (params.targetScope === 'apex') {
    return params.actorRole === 'super_admin';
  }
  return (
    params.actorRole === 'vendor_admin' &&
    params.actorTenantSlug.toLowerCase() === params.targetTenantSlug.toLowerCase()
  );
}

/**
 * Projects tenant media strictly for the active role. External portals only receive
 * published, role-targeted metadata with internalNotes stripped.
 */
export function projectMediaForRole(
  assets: MediaAsset[],
  tenantSlug: string,
  role: WtsPortalRole | 'anonymous',
  surface?: MediaSurface,
): MediaAsset[] {
  const slug = tenantSlug.toLowerCase();
  const filtered = assets
    .filter((a) => a.scope === 'vendor' && a.ownerTenantSlug.toLowerCase() === slug)
    .filter((a) => (!surface ? true : a.surface === surface))
    .filter((a) => {
      if (role === 'vendor_admin') return true;
      return a.published && (a.targetRole === 'all' || a.targetRole === role);
    })
    .sort((a, b) => a.sortOrder - b.sortOrder);

  if (role === 'vendor_admin') return filtered;
  return filtered.map(({ internalNotes: _redacted, ...rest }) => rest);
}

export function exportThemeSlideManifest(params: {
  tenantSlug: string;
  theme?: ThemeSlideManifest['theme'];
  assets: MediaAsset[];
}): ThemeSlideManifest {
  return {
    version: '1.0',
    exportedAt: new Date().toISOString(),
    tenantSlug: params.tenantSlug,
    theme: params.theme,
    slides: params.assets
      .filter((a) => a.scope === 'vendor' && a.ownerTenantSlug === params.tenantSlug)
      .sort((a, b) => a.sortOrder - b.sortOrder)
      .map((a) => ({
        titleEn: a.titleEn,
        titleAr: a.titleAr,
        captionEn: a.captionEn,
        captionAr: a.captionAr,
        mediaUrl: a.mediaUrl,
        ctaLabelEn: a.ctaLabelEn,
        ctaLabelAr: a.ctaLabelAr,
        ctaUrl: a.ctaUrl,
        motionMode: a.motionMode,
        durationSec: a.durationSec,
        targetRole: a.targetRole,
        surface: a.surface,
      })),
  };
}

export function validateAndImportManifest(
  rawJson: string,
  tenantSlug: string,
): {
  ok: boolean;
  theme?: ThemeSlideManifest['theme'];
  assets: MediaAsset[];
  quarantined: string[];
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return { ok: false, assets: [], quarantined: ['Malformed JSON syntax.'] };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, assets: [], quarantined: ['Manifest root must be a JSON object.'] };
  }
  const obj = parsed as Record<string, unknown>;
  const quarantined: string[] = [];
  let theme: ThemeSlideManifest['theme'];

  if (obj.theme && typeof obj.theme === 'object' && !Array.isArray(obj.theme)) {
    const t = obj.theme as Record<string, unknown>;
    const candidate: ThemeSlideManifest['theme'] = {};
    if (typeof t.presetId === 'string') {
      if (t.presetId in THEME_PRESETS) {
        candidate.presetId = t.presetId as ThemePresetId;
      } else {
        quarantined.push(`Unknown theme preset "${t.presetId}".`);
      }
    }
    for (const key of ['primary', 'secondary', 'accent'] as const) {
      if (typeof t[key] === 'string' && t[key]) {
        if (isValidHexColor(t[key] as string)) {
          candidate[key] = (t[key] as string).toUpperCase();
        } else {
          quarantined.push(`Invalid hex color for ${key}: "${String(t[key])}".`);
        }
      }
    }
    theme = candidate;
  }

  const assets: MediaAsset[] = [];
  if (Array.isArray(obj.slides)) {
    obj.slides.slice(0, 40).forEach((entry, idx) => {
      if (!entry || typeof entry !== 'object') {
        quarantined.push(`Slide ${idx + 1}: invalid record.`);
        return;
      }
      const s = entry as Record<string, unknown>;
      const mediaCheck = sanitizeCtaUrl(typeof s.mediaUrl === 'string' ? s.mediaUrl : '');
      const ctaCheck = sanitizeCtaUrl(typeof s.ctaUrl === 'string' ? s.ctaUrl : '');
      if (!mediaCheck.ok || !ctaCheck.ok) {
        quarantined.push(`Slide ${idx + 1}: ${mediaCheck.reason || ctaCheck.reason}`);
        return;
      }
      const motion =
        typeof s.motionMode === 'string' && ALLOWED_MOTION_MODES.includes(s.motionMode as MotionMode)
          ? (s.motionMode as MotionMode)
          : 'panoramic_ken_burns';
      assets.push({
        id: `imp-${Date.now()}-${idx}`,
        scope: 'vendor',
        ownerTenantSlug: tenantSlug,
        surface: 'vendor_home',
        mediaType: 'image',
        targetRole: 'all',
        titleEn: sanitizePlainText(String(s.titleEn || `Slide ${idx + 1}`), 180),
        titleAr: sanitizePlainText(String(s.titleAr || ''), 180),
        captionEn: sanitizePlainText(String(s.captionEn || ''), 400),
        captionAr: sanitizePlainText(String(s.captionAr || ''), 400),
        altEn: sanitizePlainText(String(s.titleEn || `Slide ${idx + 1}`), 200),
        altAr: sanitizePlainText(String(s.titleAr || ''), 200),
        mediaUrl: mediaCheck.url,
        backdropGradient: 'linear-gradient(135deg, #0b2438 0%, #0f766e 55%, #0b1120 100%)',
        ctaLabelEn: sanitizePlainText(String(s.ctaLabelEn || ''), 80),
        ctaLabelAr: sanitizePlainText(String(s.ctaLabelAr || ''), 80),
        ctaUrl: ctaCheck.url,
        motionMode: motion,
        durationSec: Math.max(2, Math.min(60, Number(s.durationSec) || 6)),
        sortOrder: idx,
        published: false,
        slides: [],
        updatedAt: new Date().toISOString(),
      });
    });
  }

  return { ok: true, theme, assets, quarantined };
}

export const APEX_SEED_MEDIA: MediaAsset[] = [
  {
    id: 'apex-slide-1',
    scope: 'apex',
    ownerTenantSlug: 'apex',
    surface: 'apex_hero',
    mediaType: 'image',
    targetRole: 'all',
    titleEn: 'Isolated Multi-Tenant Water Trucking Operations',
    titleAr: 'عمليات نقل المياه متعددة المستأجرين بعزل كامل',
    captionEn:
      'Every approved vendor runs inside its own dedicated subdomain with role-separated portals for clients, haulers, water sources, and receiving sites.',
    captionAr:
      'يعمل كل مزوّد معتمد ضمن نطاقه الفرعي المستقل مع بوابات معزولة الصلاحيات للعملاء ومقاولي النقل ومصادر المياه والمواقع المستفيدة.',
    altEn: 'Panoramic water logistics stage',
    altAr: 'مشهد بانورامي لعمليات نقل المياه',
    mediaUrl: '',
    backdropGradient: 'linear-gradient(125deg, #061523 0%, #0f4c5c 48%, #0b1120 100%)',
    ctaLabelEn: 'Register Workspace',
    ctaLabelAr: 'تسجيل مساحة عمل',
    ctaUrl: '#register-workspace',
    motionMode: 'panoramic_ken_burns',
    durationSec: 7,
    sortOrder: 0,
    published: true,
    slides: [],
    updatedAt: '2026-12-01T00:00:00Z',
  },
  {
    id: 'apex-slide-2',
    scope: 'apex',
    ownerTenantSlug: 'apex',
    surface: 'apex_hero',
    mediaType: 'image',
    targetRole: 'all',
    titleEn: 'Zero-Knowledge Commercial Firewalls & Audit Trails',
    titleAr: 'جدران حماية تجارية بدون كشف البيانات وسجل تدقيق كامل',
    captionEn:
      'Strict DTO projections keep client budgets, vendor margins, and subcontractor haulage rates segregated while recording every access decision.',
    captionAr:
      'تحافظ الإسقاطات الصارمة على فصل ميزانيات العملاء وهوامش المزوّدين وأسعار مقاولي النقل مع توثيق كل قرار وصول.',
    altEn: 'Water quality and compliance control stage',
    altAr: 'منصة مراقبة جودة المياه والامتثال',
    mediaUrl: '',
    backdropGradient: 'linear-gradient(125deg, #0b1120 0%, #1b4332 52%, #082f49 100%)',
    ctaLabelEn: 'Workspace Lookup',
    ctaLabelAr: 'البحث عن مساحة عمل',
    ctaUrl: '#workspace-lookup',
    motionMode: 'panoramic_scroll',
    durationSec: 7,
    sortOrder: 1,
    published: true,
    slides: [],
    updatedAt: '2026-12-01T00:00:00Z',
  },
  {
    id: 'apex-slide-3',
    scope: 'apex',
    ownerTenantSlug: 'apex',
    surface: 'apex_hero',
    mediaType: 'pptx',
    targetRole: 'all',
    titleEn: 'Field-Ready F-01 to F-09 Digital Forms & Round-Trip Excel',
    titleAr: 'نماذج ميدانية رقمية وتكامل كامل مع ملفات إكسل',
    captionEn:
      'Capture FRC residuals, seal numbers, tanker compliance, and bilateral sign-offs in bilingual EN/AR views tuned for desktop and mobile.',
    captionAr:
      'سجّل نسب الكلور الحر وأرقام الأختام وامتثال الصهاريج والتوقيعات المزدوجة بواجهتين عربية وإنجليزية متوافقتين مع الهاتف والحاسوب.',
    altEn: 'Digital field documentation showcase',
    altAr: 'عرض التوثيق الميداني الرقمي',
    mediaUrl: '',
    backdropGradient: 'linear-gradient(125deg, #172554 0%, #0f766e 58%, #090d16 100%)',
    ctaLabelEn: 'Register Workspace',
    ctaLabelAr: 'تسجيل مساحة عمل',
    ctaUrl: '#register-workspace',
    motionMode: 'crossfade',
    durationSec: 8,
    sortOrder: 2,
    published: true,
    slides: [
      {
        index: 1,
        title: 'Digital Dispatch & Waybill Verification',
        bullets: ['Trucker seal logging', 'FRC residual check (0.2–0.5 mg/L)', 'Timestamped sign-off'],
        speakerNotes: 'Overview deck frame for prospective water-trucking vendors.',
      },
      {
        index: 2,
        title: 'Round-Trip Excel Integrity',
        bullets: ['Quarantine malformed rows', 'Preserve client & vendor rate formulas', 'Zero cross-party leakage'],
        speakerNotes: 'Demonstrates safe spreadsheet workflows without manual re-entry.',
      },
    ],
    updatedAt: '2026-12-01T00:00:00Z',
  },
];

export function createVendorSeedMedia(tenantSlug: string, brandName: string, primaryHex: string): MediaAsset[] {
  const safePrimary = isValidHexColor(primaryHex) ? primaryHex : '#0F766E';
  return [
    {
      id: `${tenantSlug}-slide-1`,
      scope: 'vendor',
      ownerTenantSlug: tenantSlug,
      surface: 'vendor_home',
      mediaType: 'image',
      targetRole: 'all',
      titleEn: `${brandName} — Potable Water Dispatch Hub`,
      titleAr: `${brandName} — مركز تشغيل ونقل المياه الصالحة للشرب`,
      captionEn:
        'Authorized command surface for daily fleet dispatch, FRC chlorination checks, waybill sign-off, and role-isolated invoicing.',
      captionAr:
        'منصة معتمدة لإدارة التشغيل اليومي للأسطول وفحوصات الكلور الحر واعتماد سندات التسليم والفوترة المعزولة.',
      altEn: `${brandName} panoramic dispatch hero`,
      altAr: `واجهة عمليات ${brandName}`,
      mediaUrl: '',
      backdropGradient: `linear-gradient(125deg, #0b1120 0%, ${safePrimary} 60%, #061523 100%)`,
      ctaLabelEn: 'Sign In Below',
      ctaLabelAr: 'تسجيل الدخول أدناه',
      ctaUrl: '#vendor-signin',
      motionMode: 'panoramic_ken_burns',
      durationSec: 7,
      sortOrder: 0,
      published: true,
      slides: [],
      updatedAt: '2026-12-01T00:00:00Z',
    },
    {
      id: `${tenantSlug}-slide-2`,
      scope: 'vendor',
      ownerTenantSlug: tenantSlug,
      surface: 'vendor_home',
      mediaType: 'image',
      targetRole: 'all',
      titleEn: 'Protected Partner Access via Vendor-Issued Links',
      titleAr: 'دخول محمي للشركاء عبر روابط خاصة يصدرها المزوّد',
      captionEn:
        'Clients, haulers, water sources, and receiving sites access only their assigned portal scope with full audit logging.',
      captionAr:
        'يدخل العملاء ومقاولو النقل ومصادر المياه والمواقع المستفيدة إلى نطاقهم المخصص فقط مع سجل تدقيق شامل.',
      altEn: 'Role-isolated partner access banner',
      altAr: 'لافتة الوصول المعزول للشركاء',
      mediaUrl: '',
      backdropGradient: `linear-gradient(125deg, #0f172a 0%, #0f766e 50%, ${safePrimary} 100%)`,
      ctaLabelEn: '',
      ctaLabelAr: '',
      ctaUrl: '',
      motionMode: 'panoramic_scroll',
      durationSec: 8,
      sortOrder: 1,
      published: true,
      slides: [],
      updatedAt: '2026-12-01T00:00:00Z',
    },
  ];
}
