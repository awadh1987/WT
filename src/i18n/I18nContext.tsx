import { ReactNode, createContext, useContext, useEffect, useMemo, useState } from 'react';
import {
  AppLocale,
  LOCALE_STORAGE_KEY,
  TextDirection,
  TranslationKey,
  detectInitialLocale,
  getLocaleDirection,
  translate,
} from './translations';

interface I18nContextValue {
  locale: AppLocale;
  dir: TextDirection;
  isRtl: boolean;
  setLocale: (next: AppLocale) => void;
  toggleLocale: () => void;
  t: (key: TranslationKey | string, vars?: Record<string, string | number>) => string;
}

const I18nContext = createContext<I18nContextValue | null>(null);

function readInitialLocale(): AppLocale {
  if (typeof window === 'undefined') return 'en';
  let stored: string | null = null;
  try {
    stored = window.localStorage.getItem(LOCALE_STORAGE_KEY);
  } catch {
    stored = null;
  }
  return detectInitialLocale({
    search: window.location.search,
    stored,
    browserLang: window.navigator?.language ?? null,
  });
}

export function I18nProvider({ children }: { children: ReactNode }) {
  const [locale, setLocaleState] = useState<AppLocale>(() => readInitialLocale());
  const dir = getLocaleDirection(locale);

  useEffect(() => {
    if (typeof document !== 'undefined') {
      document.documentElement.lang = locale;
      document.documentElement.dir = dir;
    }
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        window.localStorage.setItem(LOCALE_STORAGE_KEY, locale);
      }
    } catch {
      // ignore storage errors in restricted iframes
    }
  }, [locale, dir]);

  const value = useMemo<I18nContextValue>(
    () => ({
      locale,
      dir,
      isRtl: dir === 'rtl',
      setLocale: (next) => setLocaleState(next),
      toggleLocale: () => setLocaleState((prev) => (prev === 'en' ? 'ar' : 'en')),
      t: (key, vars) => translate(locale, key, vars),
    }),
    [locale, dir],
  );

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n(): I18nContextValue {
  const ctx = useContext(I18nContext);
  if (!ctx) {
    return {
      locale: 'en',
      dir: 'ltr',
      isRtl: false,
      setLocale: () => {},
      toggleLocale: () => {},
      t: (key, vars) => translate('en', key, vars),
    };
  }
  return ctx;
}
