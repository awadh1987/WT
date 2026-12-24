import { AlertTriangle, Lock } from 'lucide-react';
import { useI18n } from '../i18n/I18nContext';
import { PortalRole, SubscriptionStatus } from '../types/erp';

interface BillingGateBannerProps {
  status: SubscriptionStatus;
  gracePeriodEndsAt?: string;
  role: PortalRole;
  onGoToBilling: () => void;
}

export function BillingGateBanner({
  status,
  gracePeriodEndsAt,
  role,
  onGoToBilling,
}: BillingGateBannerProps) {
  const { t, locale } = useI18n();

  if (status === 'active' || status === 'trial') {
    return null;
  }

  const isSuspended = status === 'suspended';
  const dateStr = gracePeriodEndsAt ? gracePeriodEndsAt.slice(0, 10) : '';

  return (
    <div
      role="alert"
      className={`rounded-lg border px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-start ${
        isSuspended
          ? 'bg-red-950/40 border-red-800/80 text-red-100'
          : 'bg-amber-950/40 border-amber-700/70 text-amber-100'
      }`}
    >
      <div className="flex items-start gap-3">
        {isSuspended ? (
          <Lock className="w-4 h-4 mt-0.5 text-red-400 shrink-0" aria-hidden="true" />
        ) : (
          <AlertTriangle className="w-4 h-4 mt-0.5 text-amber-400 shrink-0" aria-hidden="true" />
        )}
        <div className="text-xs leading-relaxed">
          <span className="font-semibold">
            {isSuspended ? t('gate.suspendedTitle') : t('gate.pastDueTitle')}:{' '}
          </span>
          <span>
            {isSuspended
              ? locale === 'ar'
                ? 'تم إيقاف عمليات الإدخال والتعديل مؤقتاً حتى تسوية فاتورة الاشتراك. تبقى شاشات العرض والفوترة متاحة.'
                : 'Operational write actions (deliveries, facilities, invoicing) are paused until the platform subscription invoice is settled. All read views and Billing endpoints remain accessible.'
              : locale === 'ar'
                ? `يرجى سداد الاشتراك قبل ${dateStr || 'انتهاء فترة السماح'} لتجنب التحويل إلى وضع القراءة فقط.`
                : `Please submit subscription payment before ${dateStr || 'grace expiry'} to avoid read-only suspension.`}
          </span>
        </div>
      </div>

      {role === 'wac_admin' && (
        <button
          type="button"
          onClick={onGoToBilling}
          className={`px-3.5 py-1.5 text-xs font-medium rounded-md whitespace-nowrap shrink-0 transition-colors ${
            isSuspended
              ? 'bg-red-600 hover:bg-red-500 text-white'
              : 'bg-amber-600 hover:bg-amber-500 text-slate-950'
          }`}
        >
          {t('gate.goToBilling')}
        </button>
      )}
    </div>
  );
}
