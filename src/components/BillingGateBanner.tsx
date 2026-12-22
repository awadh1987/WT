import { AlertTriangle, Lock } from 'lucide-react';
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
  if (status === 'active' || status === 'trial') {
    return null;
  }

  const isSuspended = status === 'suspended';

  return (
    <div
      role="alert"
      className={`rounded-lg border px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3 ${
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
            {isSuspended
              ? 'Read-Only Mode (HTTP 402 Billing Gate Active): '
              : 'Subscription Past Due (Grace Period Active): '}
          </span>
          <span>
            {isSuspended
              ? 'Operational write actions (deliveries, facilities, invoicing) are paused until the platform subscription invoice is settled. All read views and Billing endpoints remain accessible.'
              : `Please submit subscription payment before ${gracePeriodEndsAt ? gracePeriodEndsAt.slice(0, 10) : 'grace expiry'} to avoid read-only suspension.`}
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
          Open Billing &amp; Pay
        </button>
      )}
    </div>
  );
}
