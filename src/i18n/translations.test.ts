import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  TRANSLATIONS,
  detectInitialLocale,
  getLocaleDirection,
  normalizeLocale,
  translate,
} from './translations';

describe('Bilingual EN/AR i18n dictionary and RTL utilities', () => {
  it('maps en -> ltr and ar -> rtl', () => {
    assert.equal(getLocaleDirection('en'), 'ltr');
    assert.equal(getLocaleDirection('ar'), 'rtl');
  });

  it('normalizes language codes safely', () => {
    assert.equal(normalizeLocale('ar'), 'ar');
    assert.equal(normalizeLocale('ar-YE'), 'ar');
    assert.equal(normalizeLocale('EN-US'), 'en');
    assert.equal(normalizeLocale('fr'), null);
    assert.equal(normalizeLocale(undefined), null);
  });

  it('detects initial locale in priority order (query > stored > tenantDefault > browser > en)', () => {
    assert.equal(
      detectInitialLocale({ search: '?lang=ar', stored: 'en', tenantDefault: 'en', browserLang: 'en' }),
      'ar',
    );
    assert.equal(
      detectInitialLocale({ search: '', stored: 'ar', tenantDefault: 'en', browserLang: 'en' }),
      'ar',
    );
    assert.equal(
      detectInitialLocale({ search: '', stored: null, tenantDefault: 'ar', browserLang: 'en' }),
      'ar',
    );
    assert.equal(
      detectInitialLocale({ search: '', stored: null, tenantDefault: null, browserLang: 'ar-SA' }),
      'ar',
    );
    assert.equal(detectInitialLocale({}), 'en');
  });

  it('has complete non-empty Arabic translations for every English key', () => {
    const enKeys = Object.keys(TRANSLATIONS.en) as (keyof typeof TRANSLATIONS.en)[];
    assert.ok(enKeys.length >= 90, 'Expected comprehensive bilingual dictionary');
    for (const key of enKeys) {
      const enVal = TRANSLATIONS.en[key];
      const arVal = TRANSLATIONS.ar[key];
      assert.ok(typeof enVal === 'string' && enVal.trim().length > 0, `Empty EN key: ${key}`);
      assert.ok(typeof arVal === 'string' && arVal.trim().length > 0, `Empty AR key: ${key}`);
    }
  });

  it('interpolates template variables and falls back safely for unknown keys', () => {
    assert.equal(
      translate('en', 'common.returnTo', { host: 'wts-ye.online' }),
      'Return to wts-ye.online',
    );
    assert.equal(
      translate('ar', 'common.returnTo', { host: 'wts-ye.online' }),
      'العودة إلى wts-ye.online',
    );
    assert.equal(translate('ar', 'nonexistent.key.fallback'), 'nonexistent.key.fallback');
  });
});
