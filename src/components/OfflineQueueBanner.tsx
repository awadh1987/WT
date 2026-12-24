import React, { useEffect, useState } from 'react';
import { CloudOff, RefreshCw, Wifi } from 'lucide-react';
import { useI18n } from '../i18n/I18nContext';
import { loadOfflineQueue, saveOfflineQueue } from '../utils/userProfileAndAuth';
import type { WtsPortalRole } from '../types/erp';

interface OfflineQueueBannerProps {
  tenantSlug: string;
  role: WtsPortalRole;
}

const FIELD_ROLES: WtsPortalRole[] = [
  'subcontractor_portal',
  'beneficiary_portal',
  'water_source_portal',
];

export const OfflineQueueBanner: React.FC<OfflineQueueBannerProps> = ({ tenantSlug, role }) => {
  const { locale } = useI18n();
  const isFieldRole = FIELD_ROLES.includes(role);
  const [online, setOnline] = useState(
    typeof navigator === 'undefined' ? true : navigator.onLine,
  );
  const [queuedCount, setQueuedCount] = useState(0);
  const [syncing, setSyncing] = useState(false);

  useEffect(() => {
    if (!isFieldRole) return;
    setQueuedCount(loadOfflineQueue(tenantSlug, role).length);
    const goOn = () => setOnline(true);
    const goOff = () => setOnline(false);
    window.addEventListener('online', goOn);
    window.addEventListener('offline', goOff);
    return () => {
      window.removeEventListener('online', goOn);
      window.removeEventListener('offline', goOff);
    };
  }, [isFieldRole, tenantSlug, role]);

  if (!isFieldRole || (online && queuedCount === 0)) return null;

  const handleRetrySync = () => {
    setSyncing(true);
    window.setTimeout(() => {
      if (online) {
        saveOfflineQueue(tenantSlug, role, []);
        setQueuedCount(0);
      }
      setSyncing(false);
    }, 450);
  };

  return (
    <div
      className={`mb-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border px-4 py-2 text-xs ${
        online
          ? 'border-sky-500/35 bg-sky-500/10 text-sky-100'
          : 'border-amber-500/40 bg-amber-500/10 text-amber-100'
      }`}
    >
      <div className="flex items-center gap-2">
        {online ? <Wifi className="h-4 w-4 text-sky-300" /> : <CloudOff className="h-4 w-4 text-amber-300" />}
        <span>
          {online
            ? locale === 'ar'
              ? `الاتصال متاح · ${queuedCount} مسودة ميدانية بانتظار المزامنة`
              : `Connection restored · ${queuedCount} field draft(s) queued to sync`
            : locale === 'ar'
              ? `وضع عدم الاتصال · تُحفظ مسوداتك محلياً (${queuedCount} بالانتظار)`
              : `Offline field mode · drafts are queued safely (${queuedCount} pending)`}
        </span>
      </div>
      {online && queuedCount > 0 && (
        <button
          type="button"
          onClick={handleRetrySync}
          disabled={syncing}
          className="inline-flex items-center gap-1 rounded-md border border-sky-400/40 bg-sky-500/20 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-sky-500/30"
        >
          <RefreshCw className={`h-3 w-3 ${syncing ? 'animate-spin' : ''}`} />
          {locale === 'ar' ? 'مزامنة الآن' : 'Retry Sync'}
        </button>
      )}
    </div>
  );
};
