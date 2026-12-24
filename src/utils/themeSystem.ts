export type ThemePresetId =
  | 'executive_slate'
  | 'maritime_glass'
  | 'nordic_frosted_light'
  | 'desert_amber_glass'
  | 'high_contrast_ops'
  | 'midnight_obsidian';

export type GlassElevation = 'flat' | 'soft' | 'elevated';

export interface GlassSettings {
  blurPx: number;
  surfaceOpacity: number;
  borderAlpha: number;
  elevation: GlassElevation;
}

export interface ThemePalette {
  primary: string;
  secondary: string;
  accent: string;
  bg: string;
  card: string;
  text: string;
  muted: string;
}

export interface ThemePresetDefinition {
  id: ThemePresetId;
  labelEn: string;
  labelAr: string;
  descriptionEn: string;
  descriptionAr: string;
  isLight: boolean;
  isGlass: boolean;
  palette: ThemePalette;
  glass: GlassSettings;
}

export interface UserThemePreference {
  presetId?: ThemePresetId;
  customPrimary?: string;
  customSecondary?: string;
  customAccent?: string;
  glass?: Partial<GlassSettings>;
  updatedAt?: string;
}

export interface EffectiveTheme {
  presetId: ThemePresetId;
  isLight: boolean;
  isGlass: boolean;
  palette: ThemePalette;
  glass: GlassSettings;
  source: 'user' | 'tenant' | 'apex';
}

export interface ContrastEvaluation {
  ratio: number;
  aaNormal: boolean;
  aaLarge: boolean;
  aaaNormal: boolean;
  level: 'AAA' | 'AA' | 'AA-Large' | 'Fail';
}

export const THEME_PRESETS: Record<ThemePresetId, ThemePresetDefinition> = {
  executive_slate: {
    id: 'executive_slate',
    labelEn: 'Executive Slate',
    labelAr: 'الأردواز التنفيذي',
    descriptionEn: 'Clean deep navy surface with crisp teal and cobalt accents.',
    descriptionAr: 'سطح كحلي داكن هادئ مع ألوان تركواز وكوبالت واضحة.',
    isLight: false,
    isGlass: false,
    palette: {
      primary: '#1B54B2',
      secondary: '#0F766E',
      accent: '#D97706',
      bg: '#0B1120',
      card: '#0F172A',
      text: '#F1F5F9',
      muted: '#94A3B8',
    },
    glass: { blurPx: 0, surfaceOpacity: 1, borderAlpha: 0.14, elevation: 'soft' },
  },
  maritime_glass: {
    id: 'maritime_glass',
    labelEn: 'Maritime Glass',
    labelAr: 'زجاج بحري شفاف',
    descriptionEn: 'Translucent deep ocean panels with frosted specular borders.',
    descriptionAr: 'ألواح زجاجية شفافة بدرجات المحيط مع حواف مصقولة.',
    isLight: false,
    isGlass: true,
    palette: {
      primary: '#0EA5E9',
      secondary: '#0D9488',
      accent: '#38BDF8',
      bg: '#061523',
      card: '#0B2438',
      text: '#F0F9FF',
      muted: '#93C5FD',
    },
    glass: { blurPx: 14, surfaceOpacity: 0.72, borderAlpha: 0.22, elevation: 'elevated' },
  },
  nordic_frosted_light: {
    id: 'nordic_frosted_light',
    labelEn: 'Nordic Frosted Light',
    labelAr: 'ثلجي فاتح مصقول',
    descriptionEn: 'Airy light frosted glass built for bright field daylight.',
    descriptionAr: 'واجهة زجاجية فاتحة مريحة للعمل الميداني في ضوء النهار.',
    isLight: true,
    isGlass: true,
    palette: {
      primary: '#0F766E',
      secondary: '#1D4ED8',
      accent: '#B45309',
      bg: '#F1F5F9',
      card: '#FFFFFF',
      text: '#0F172A',
      muted: '#475569',
    },
    glass: { blurPx: 12, surfaceOpacity: 0.84, borderAlpha: 0.18, elevation: 'soft' },
  },
  desert_amber_glass: {
    id: 'desert_amber_glass',
    labelEn: 'Desert Amber Glass',
    labelAr: 'زجاج العنبر الصحراوي',
    descriptionEn: 'Warm charcoal-bronze frosted surfaces inspired by arid logistics.',
    descriptionAr: 'ألواح زجاجية دافئة مستوحاة من عمليات الإمداد الميدانية.',
    isLight: false,
    isGlass: true,
    palette: {
      primary: '#D97706',
      secondary: '#0F766E',
      accent: '#F59E0B',
      bg: '#14110E',
      card: '#211B16',
      text: '#FEF3C7',
      muted: '#D6C3A5',
    },
    glass: { blurPx: 12, surfaceOpacity: 0.76, borderAlpha: 0.2, elevation: 'soft' },
  },
  high_contrast_ops: {
    id: 'high_contrast_ops',
    labelEn: 'High-Contrast Ops',
    labelAr: 'تباين عالٍ للعمليات',
    descriptionEn: 'Solid maximum-contrast surfaces optimized for outdoor tablets.',
    descriptionAr: 'تباين أقصى صلب مخصص للأجهزة اللوحية في الميدان.',
    isLight: false,
    isGlass: false,
    palette: {
      primary: '#22D3EE',
      secondary: '#4ADE80',
      accent: '#FACC15',
      bg: '#020617',
      card: '#090D16',
      text: '#FFFFFF',
      muted: '#E2E8F0',
    },
    glass: { blurPx: 0, surfaceOpacity: 1, borderAlpha: 0.35, elevation: 'flat' },
  },
  midnight_obsidian: {
    id: 'midnight_obsidian',
    labelEn: 'Midnight Obsidian',
    labelAr: 'أوبسيديان منتصف الليل',
    descriptionEn: 'Minimal OLED charcoal dark mode with subtle indigo depth.',
    descriptionAr: 'وضع داكن عميق بخلفية فحمية هادئة وتفاصيل دقيقة.',
    isLight: false,
    isGlass: true,
    palette: {
      primary: '#6366F1',
      secondary: '#14B8A6',
      accent: '#F59E0B',
      bg: '#05070B',
      card: '#0E121B',
      text: '#F8FAFC',
      muted: '#94A3B8',
    },
    glass: { blurPx: 10, surfaceOpacity: 0.86, borderAlpha: 0.14, elevation: 'elevated' },
  },
};

export const THEME_PRESET_LIST: ThemePresetDefinition[] = Object.values(THEME_PRESETS);

const HEX_RE = /^#[0-9a-fA-F]{6}$/;

export function isValidHexColor(value: string | undefined | null): value is string {
  return typeof value === 'string' && HEX_RE.test(value.trim());
}

export function normalizeHex(value: string | undefined, fallback: string): string {
  if (!value) return fallback;
  const trimmed = value.trim().toUpperCase();
  return HEX_RE.test(trimmed) ? trimmed : fallback;
}

export function clampGlassSettings(input?: Partial<GlassSettings>): GlassSettings {
  const blurRaw = typeof input?.blurPx === 'number' && Number.isFinite(input.blurPx) ? input.blurPx : 10;
  const opRaw =
    typeof input?.surfaceOpacity === 'number' && Number.isFinite(input.surfaceOpacity)
      ? input.surfaceOpacity
      : 0.85;
  const borderRaw =
    typeof input?.borderAlpha === 'number' && Number.isFinite(input.borderAlpha)
      ? input.borderAlpha
      : 0.16;
  const elevation: GlassElevation =
    input?.elevation === 'flat' || input?.elevation === 'elevated' ? input.elevation : 'soft';

  return {
    blurPx: Math.max(0, Math.min(24, Math.round(blurRaw))),
    surfaceOpacity: Number(Math.max(0.42, Math.min(1, opRaw)).toFixed(2)),
    borderAlpha: Number(Math.max(0.05, Math.min(0.45, borderRaw)).toFixed(2)),
    elevation,
  };
}

function hexToRgb(hex: string): [number, number, number] {
  const clean = normalizeHex(hex, '#0F172A').slice(1);
  return [
    parseInt(clean.slice(0, 2), 16),
    parseInt(clean.slice(2, 4), 16),
    parseInt(clean.slice(4, 6), 16),
  ];
}

export function getRelativeLuminance(hex: string): number {
  const [r, g, b] = hexToRgb(hex).map((c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function getContrastRatio(foregroundHex: string, backgroundHex: string): number {
  const l1 = getRelativeLuminance(foregroundHex);
  const l2 = getRelativeLuminance(backgroundHex);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return Number(((lighter + 0.05) / (darker + 0.05)).toFixed(2));
}

export function evaluateWcagContrast(foregroundHex: string, backgroundHex: string): ContrastEvaluation {
  const ratio = getContrastRatio(foregroundHex, backgroundHex);
  const aaaNormal = ratio >= 7;
  const aaNormal = ratio >= 4.5;
  const aaLarge = ratio >= 3;
  const level: ContrastEvaluation['level'] = aaaNormal
    ? 'AAA'
    : aaNormal
      ? 'AA'
      : aaLarge
        ? 'AA-Large'
        : 'Fail';
  return { ratio, aaNormal, aaLarge, aaaNormal, level };
}

export function hexToRgbaString(hex: string, alpha: number): string {
  const [r, g, b] = hexToRgb(hex);
  const clamped = Math.max(0, Math.min(1, alpha));
  return `rgba(${r}, ${g}, ${b}, ${clamped})`;
}

export function getElevationShadow(elevation: GlassElevation, isLight: boolean): string {
  if (elevation === 'flat') return 'none';
  if (elevation === 'elevated') {
    return isLight
      ? '0 18px 42px -12px rgba(15, 23, 42, 0.16), 0 4px 12px -4px rgba(15, 23, 42, 0.08)'
      : '0 22px 48px -12px rgba(0, 0, 0, 0.58), 0 0 0 1px rgba(255,255,255,0.04)';
  }
  return isLight
    ? '0 8px 24px -8px rgba(15, 23, 42, 0.1)'
    : '0 10px 28px -10px rgba(0, 0, 0, 0.42)';
}

export function buildUserThemeStorageKey(tenantSlug: string, userId: string): string {
  const safeTenant = (tenantSlug || 'apex').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '_');
  const safeUser = (userId || 'anon').trim().toLowerCase().replace(/[^a-z0-9_@.-]/g, '_');
  return `wts_theme::${safeTenant}::${safeUser}`;
}

export function loadUserThemePreference(tenantSlug: string, userId: string): UserThemePreference | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(buildUserThemeStorageKey(tenantSlug, userId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as UserThemePreference;
    if (!parsed || typeof parsed !== 'object') return null;
    const validPreset =
      parsed.presetId && parsed.presetId in THEME_PRESETS ? parsed.presetId : undefined;
    return {
      presetId: validPreset,
      customPrimary: isValidHexColor(parsed.customPrimary) ? parsed.customPrimary.toUpperCase() : undefined,
      customSecondary: isValidHexColor(parsed.customSecondary)
        ? parsed.customSecondary.toUpperCase()
        : undefined,
      customAccent: isValidHexColor(parsed.customAccent) ? parsed.customAccent.toUpperCase() : undefined,
      glass: parsed.glass ? clampGlassSettings(parsed.glass) : undefined,
      updatedAt: parsed.updatedAt,
    };
  } catch {
    return null;
  }
}

export function saveUserThemePreference(
  tenantSlug: string,
  userId: string,
  pref: UserThemePreference | null,
): void {
  if (typeof window === 'undefined') return;
  const key = buildUserThemeStorageKey(tenantSlug, userId);
  try {
    if (!pref) {
      window.localStorage.removeItem(key);
      return;
    }
    const sanitized: UserThemePreference = {
      presetId: pref.presetId && pref.presetId in THEME_PRESETS ? pref.presetId : undefined,
      customPrimary: isValidHexColor(pref.customPrimary) ? pref.customPrimary.toUpperCase() : undefined,
      customSecondary: isValidHexColor(pref.customSecondary)
        ? pref.customSecondary.toUpperCase()
        : undefined,
      customAccent: isValidHexColor(pref.customAccent) ? pref.customAccent.toUpperCase() : undefined,
      glass: pref.glass ? clampGlassSettings(pref.glass) : undefined,
      updatedAt: new Date().toISOString(),
    };
    window.localStorage.setItem(key, JSON.stringify(sanitized));
  } catch {
    // ignore storage quota errors
  }
}

/**
 * Resolves effective theme with strict precedence:
 * 1) User personal preference (scoped to tenantSlug::userId)
 * 2) Tenant/vendor defaults
 * 3) Apex platform defaults
 */
export function resolveEffectiveTheme(params: {
  apexPresetId?: ThemePresetId;
  tenantDefaults?: {
    presetId?: ThemePresetId;
    primary?: string;
    secondary?: string;
    accent?: string;
  };
  userPreference?: UserThemePreference | null;
}): EffectiveTheme {
  const apexId: ThemePresetId =
    params.apexPresetId && params.apexPresetId in THEME_PRESETS
      ? params.apexPresetId
      : 'executive_slate';

  const hasTenant = Boolean(
    params.tenantDefaults?.presetId ||
      params.tenantDefaults?.primary ||
      params.tenantDefaults?.secondary ||
      params.tenantDefaults?.accent,
  );
  const hasUser = Boolean(
    params.userPreference?.presetId ||
      params.userPreference?.customPrimary ||
      params.userPreference?.customSecondary ||
      params.userPreference?.customAccent ||
      params.userPreference?.glass,
  );

  const chosenPresetId: ThemePresetId =
    (params.userPreference?.presetId && params.userPreference.presetId in THEME_PRESETS
      ? params.userPreference.presetId
      : undefined) ||
    (params.tenantDefaults?.presetId && params.tenantDefaults.presetId in THEME_PRESETS
      ? params.tenantDefaults.presetId
      : undefined) ||
    apexId;

  const base = THEME_PRESETS[chosenPresetId];
  const primary = normalizeHex(
    params.userPreference?.customPrimary || params.tenantDefaults?.primary,
    base.palette.primary,
  );
  const secondary = normalizeHex(
    params.userPreference?.customSecondary || params.tenantDefaults?.secondary,
    base.palette.secondary,
  );
  const accent = normalizeHex(
    params.userPreference?.customAccent || params.tenantDefaults?.accent,
    base.palette.accent,
  );

  // If contrast drops severely on a glass panel, automatically nudge opacity higher for safety
  const mergedGlass = clampGlassSettings({
    ...base.glass,
    ...(params.userPreference?.glass || {}),
  });
  const baseContrast = getContrastRatio(base.palette.text, base.palette.card);
  const safeGlass: GlassSettings =
    baseContrast < 4.5
      ? { ...mergedGlass, surfaceOpacity: Math.max(mergedGlass.surfaceOpacity, 0.92) }
      : mergedGlass;

  return {
    presetId: base.id,
    isLight: base.isLight,
    isGlass: safeGlass.blurPx > 0 || safeGlass.surfaceOpacity < 0.99,
    palette: {
      ...base.palette,
      primary,
      secondary,
      accent,
    },
    glass: safeGlass,
    source: hasUser ? 'user' : hasTenant ? 'tenant' : 'apex',
  };
}

export function applyEffectiveThemeTokens(theme: EffectiveTheme): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  root.dataset.themePreset = theme.presetId;
  root.dataset.themeMode = theme.isLight ? 'light' : 'dark';

  root.style.setProperty('--brand-primary', theme.palette.primary);
  root.style.setProperty('--brand-secondary', theme.palette.secondary);
  root.style.setProperty('--brand-accent', theme.palette.accent);
  root.style.setProperty('--surface-bg', theme.palette.bg);
  root.style.setProperty('--surface-card', theme.palette.card);
  root.style.setProperty('--surface-card-glass', hexToRgbaString(theme.palette.card, theme.glass.surfaceOpacity));
  root.style.setProperty('--surface-text', theme.palette.text);
  root.style.setProperty('--surface-muted', theme.palette.muted);
  root.style.setProperty('--glass-blur', `${theme.glass.blurPx}px`);
  root.style.setProperty('--glass-opacity', String(theme.glass.surfaceOpacity));
  root.style.setProperty('--glass-border-alpha', String(theme.glass.borderAlpha));
  root.style.setProperty(
    '--glass-border-color',
    theme.isLight
      ? `rgba(15, 23, 42, ${theme.glass.borderAlpha})`
      : `rgba(226, 232, 240, ${theme.glass.borderAlpha})`,
  );
  root.style.setProperty('--glass-shadow', getElevationShadow(theme.glass.elevation, theme.isLight));
}
