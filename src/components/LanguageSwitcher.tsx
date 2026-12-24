import { useI18n } from '../i18n/I18nContext';

interface LanguageSwitcherProps {
  compact?: boolean;
}

export function LanguageSwitcher({ compact = false }: LanguageSwitcherProps) {
  const { locale, setLocale, t } = useI18n();

  return (
    <div
      role="group"
      aria-label={t('lang.switchLabel')}
      className="inline-flex items-center rounded-md border border-slate-700 bg-slate-900/80 p-0.5 shrink-0"
    >
      <button
        type="button"
        aria-pressed={locale === 'en'}
        onClick={() => setLocale('en')}
        className={`${compact ? 'px-2 py-0.5 text-[11px]' : 'px-2.5 py-1 text-xs'} rounded font-medium transition-colors whitespace-nowrap ${
          locale === 'en'
            ? 'bg-sky-700 text-white'
            : 'text-slate-300 hover:text-white'
        }`}
      >
        {t('lang.en')}
      </button>
      <button
        type="button"
        aria-pressed={locale === 'ar'}
        onClick={() => setLocale('ar')}
        className={`${compact ? 'px-2 py-0.5 text-[11px]' : 'px-2.5 py-1 text-xs'} rounded font-medium transition-colors whitespace-nowrap ${
          locale === 'ar'
            ? 'bg-sky-700 text-white'
            : 'text-slate-300 hover:text-white'
        }`}
      >
        {t('lang.ar')}
      </button>
    </div>
  );
}
