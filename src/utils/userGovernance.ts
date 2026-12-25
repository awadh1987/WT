import type { TranslationKey } from '../i18n/translations';
import type { TenantUser, TenantWorkspaceData, WtsPortalRole } from '../types/erp';

export interface ScopeOption {
  id: string;
  label: string;
  clientId?: string;
}

export interface RoleScopeResolution {
  required: boolean;
  fieldLabelKey: TranslationKey;
  emptyHintKey: TranslationKey | null;
  options: ScopeOption[];
}

export function resolveScopeOptionsForRole(
  role: WtsPortalRole,
  workspace: Pick<TenantWorkspaceData, 'clients' | 'subcontractors' | 'waterSources' | 'facilities'>,
  boundClientId?: string,
): RoleScopeResolution {
  if (role === 'vendor_admin') {
    return {
      required: false,
      fieldLabelKey: 'users.field.scope',
      emptyHintKey: null,
      options: [],
    };
  }

  if (role === 'client_portal') {
    const clients = boundClientId
      ? workspace.clients.filter((c) => c.clientId === boundClientId)
      : workspace.clients;
    return {
      required: true,
      fieldLabelKey: 'users.field.clientScope',
      emptyHintKey: clients.length === 0 ? 'users.scopeEmpty.client' : null,
      options: clients.map((c) => ({
        id: c.clientId,
        label: [c.clientCode, c.clientName].filter(Boolean).join(' — '),
        clientId: c.clientId,
      })),
    };
  }

  if (role === 'subcontractor_portal') {
    const subs = workspace.subcontractors ?? [];
    return {
      required: true,
      fieldLabelKey: 'users.field.subScope',
      emptyHintKey: subs.length === 0 ? 'users.scopeEmpty.subcontractor' : null,
      options: subs.map((s) => ({
        id: s.subcontractorId,
        label: [s.vendorCode, s.vendorName].filter(Boolean).join(' — '),
      })),
    };
  }

  if (role === 'water_source_portal') {
    const sources = workspace.waterSources ?? [];
    return {
      required: true,
      fieldLabelKey: 'users.field.sourceScope',
      emptyHintKey: sources.length === 0 ? 'users.scopeEmpty.source' : null,
      options: sources.map((ws) => ({
        id: ws.id,
        label: [ws.code, ws.name, ws.governorate ? `(${ws.governorate})` : '']
          .filter(Boolean)
          .join(' — ')
          .replace(' — (', ' ('),
      })),
    };
  }

  // beneficiary_portal -> health_facilities (filtered by boundClientId when scoped to a client)
  const facilities = boundClientId
    ? workspace.facilities.filter((f) => f.clientId === boundClientId)
    : workspace.facilities;
  return {
    required: true,
    fieldLabelKey: 'users.field.beneficiaryScope',
    emptyHintKey: facilities.length === 0 ? 'users.scopeEmpty.beneficiary' : null,
    options: facilities.map((f) => {
      const code = f.facilityCode ? `${f.facilityCode} — ` : '';
      const gov = f.governorate || f.hubFo ? ` (${f.governorate || f.hubFo})` : '';
      return {
        id: String(f.id),
        label: `${code}${f.name}${gov}`,
        clientId: f.clientId,
      };
    }),
  };
}

export function resolveUserScopeLabel(
  user: TenantUser,
  workspace: Pick<TenantWorkspaceData, 'clients' | 'subcontractors' | 'waterSources' | 'facilities'>,
): string {
  if (user.scopeLabel) return user.scopeLabel;
  if (user.role === 'vendor_admin' || user.role === 'tenant_admin' || user.role === 'wac_admin') {
    return 'Prime Vendor Control Plane';
  }
  if (user.role === 'beneficiary_portal' && user.beneficiaryId !== undefined) {
    const fac = workspace.facilities.find((f) => f.id === user.beneficiaryId);
    if (fac) return fac.facilityCode ? `${fac.facilityCode} — ${fac.name}` : fac.name;
    return `Facility #${user.beneficiaryId}`;
  }
  if ((user.role === 'client_portal' || user.role === 'client' || user.role === 'client_who') && user.clientId) {
    const cl = workspace.clients.find((c) => c.clientId === user.clientId);
    if (cl) return `${cl.clientCode} — ${cl.clientName}`;
    return user.clientId;
  }
  if ((user.role === 'subcontractor_portal' || user.role === 'subcontractor') && user.subcontractorId) {
    const sub = workspace.subcontractors.find((s) => s.subcontractorId === user.subcontractorId);
    if (sub) return `${sub.vendorCode} — ${sub.vendorName}`;
    return user.subcontractorId;
  }
  if (user.role === 'water_source_portal' && user.sourceId) {
    const src = (workspace.waterSources ?? []).find((s) => s.id === user.sourceId);
    if (src) return `${src.code} — ${src.name}`;
    return user.sourceId;
  }
  return user.clientId || user.subcontractorId || user.sourceId || user.vendorId || 'Tenant';
}

export function canManageUserGovernance(
  actorRole: WtsPortalRole,
  actorClientId: string | undefined,
  target: TenantUser,
): boolean {
  if (actorRole === 'vendor_admin') return true;
  if (actorRole === 'client_portal') {
    const targetIsClientOrBen =
      target.role === 'client_portal' ||
      target.role === 'client' ||
      target.role === 'client_who' ||
      target.role === 'beneficiary_portal';
    return Boolean(actorClientId && target.clientId === actorClientId && targetIsClientOrBen);
  }
  return false;
}

export function applyUpdatedUserToList(users: TenantUser[], updated: TenantUser): TenantUser[] {
  const idx = users.findIndex((u) => u.id === updated.id);
  if (idx < 0) return [updated, ...users];
  return users.map((u, i) => (i === idx ? { ...u, ...updated } : u));
}
