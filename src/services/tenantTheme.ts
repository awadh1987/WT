import { TenantBranding } from '../types/erp';

/**
 * Injects white-label CSS variables, updates document.title, and swaps the browser favicon
 * dynamically per active tenant subdomain.
 */
export function applyWhiteLabelTheme(params: {
  orgName: string;
  primaryColor: string;
  secondaryColor: string;
  accentColor: string;
  faviconUrl: string;
  isPlatformRoot?: boolean;
  customTitle?: string;
}): void {
  if (typeof document === 'undefined') return;

  const root = document.documentElement;
  root.style.setProperty('--brand-primary', params.primaryColor);
  root.style.setProperty('--brand-secondary', params.secondaryColor);
  root.style.setProperty('--brand-accent', params.accentColor);

  document.title =
    params.customTitle ||
    (params.isPlatformRoot
      ? 'WTS ERP — Water Trucking Multi-Tenant SaaS'
      : `${params.orgName} — Water Trucking ERP`);

  const wtsSvgIcon = '/assets/wts_logo.svg';
  const wtsPngIcon = '/assets/wts_favicon.png';
  const resolvedIcon = params.isPlatformRoot
    ? wtsSvgIcon
    : params.faviconUrl || wtsPngIcon;
  const resolvedTouchIcon = params.isPlatformRoot
    ? wtsPngIcon
    : params.faviconUrl || wtsPngIcon;

  let link = document.querySelector<HTMLLinkElement>("link[rel='icon']");
  if (!link) {
    link = document.createElement('link');
    link.rel = 'icon';
    document.head.appendChild(link);
  }
  link.type = resolvedIcon.endsWith('.svg') ? 'image/svg+xml' : 'image/png';
  link.href = resolvedIcon;

  let altLink = document.querySelector<HTMLLinkElement>("link[rel='alternate icon']");
  if (!altLink) {
    altLink = document.createElement('link');
    altLink.rel = 'alternate icon';
    document.head.appendChild(altLink);
  }
  altLink.type = 'image/png';
  altLink.href = resolvedTouchIcon;

  let appleLink = document.querySelector<HTMLLinkElement>("link[rel='apple-touch-icon']");
  if (!appleLink) {
    appleLink = document.createElement('link');
    appleLink.rel = 'apple-touch-icon';
    document.head.appendChild(appleLink);
  }
  appleLink.href = resolvedTouchIcon;
}

export interface ApiTenantInfoResponse {
  is_platform_root: boolean;
  tenant_id?: string;
  slug?: string;
  subdomain?: string;
  org_name?: string;
  brand_name?: string;
  logo_url?: string;
  favicon_url?: string;
  colors?: {
    primary: string;
    secondary: string;
    accent: string;
  };
  subscription_status?: 'trial' | 'active' | 'past_due' | 'suspended';
}

/**
 * Calls GET /api/public/tenant-info when the FastAPI backend is reachable.
 * Returns null gracefully when running standalone in Vite preview so local tenant seed state takes over.
 */
export async function fetchPublicTenantInfo(
  forwardedHost?: string,
): Promise<ApiTenantInfoResponse | null> {
  const apiBase = (import.meta as unknown as { env?: Record<string, string | undefined> }).env
    ?.VITE_API_BASE_URL;
  const isStandaloneVitePreview =
    typeof window !== 'undefined' &&
    (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1') &&
    window.location.port === '3000' &&
    !apiBase;

  if (isStandaloneVitePreview) {
    return null;
  }

  try {
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (forwardedHost) {
      headers['X-Forwarded-Host'] = forwardedHost;
    }
    const url = `${apiBase ? apiBase.replace(/\/$/, '') : ''}/api/public/tenant-info`;
    const res = await fetch(url, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(1200),
    });
    if (!res.ok) return null;
    const contentType = res.headers.get('content-type') || '';
    if (!contentType.includes('application/json')) return null;
    return (await res.json()) as ApiTenantInfoResponse;
  } catch {
    return null;
  }
}

export function applyBrandingObject(branding: TenantBranding): void {
  applyWhiteLabelTheme({
    orgName: branding.displayName,
    primaryColor: branding.primaryColor,
    secondaryColor: branding.secondaryColor,
    accentColor: branding.accentColor,
    faviconUrl: branding.faviconUrl,
    isPlatformRoot: false,
  });
}
