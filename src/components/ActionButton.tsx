import { ButtonHTMLAttributes, ReactNode } from 'react';
import { TwelveSegmentSpinner } from './ui/BrandedProcessingOverlay';

interface ActionButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  loading?: boolean;
  loadingLabel?: string;
  children: ReactNode;
}

/**
 * Reusable double-click-safe mutation button that automatically disables itself,
 * sets `aria-busy`, and renders a crisp 12-segment cycle indicator while in flight.
 */
export function ActionButton({
  loading = false,
  loadingLabel,
  disabled,
  children,
  className = '',
  type = 'button',
  ...rest
}: ActionButtonProps) {
  const isDisabled = Boolean(disabled || loading);
  return (
    <button
      type={type}
      disabled={isDisabled}
      aria-busy={loading || undefined}
      className={`inline-flex items-center justify-center gap-1.5 disabled:opacity-60 disabled:cursor-not-allowed ${className}`}
      {...rest}
    >
      {loading && <TwelveSegmentSpinner size={14} color="currentColor" />}
      <span>{loading && loadingLabel ? loadingLabel : children}</span>
    </button>
  );
}
