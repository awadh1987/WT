import assert from 'node:assert/strict';
import test from 'node:test';
import {
  THEME_PRESET_LIST,
  buildUserThemeStorageKey,
  clampGlassSettings,
  evaluateWcagContrast,
  resolveEffectiveTheme,
} from './themeSystem';

test('defines all 6 required theme presets with valid WCAG card contrast', () => {
  assert.equal(THEME_PRESET_LIST.length, 6);
  for (const preset of THEME_PRESET_LIST) {
    const check = evaluateWcagContrast(preset.palette.text, preset.palette.card);
    assert.equal(
      check.aaNormal,
      true,
      `Preset ${preset.id} text/card contrast must meet WCAG AA (got ${check.ratio})`,
    );
  }
});

test('clamps glass blur, opacity, and border alpha safely', () => {
  const clamped = clampGlassSettings({
    blurPx: 99,
    surfaceOpacity: 0.05,
    borderAlpha: 5,
    elevation: 'elevated',
  });
  assert.equal(clamped.blurPx, 24);
  assert.equal(clamped.surfaceOpacity, 0.42);
  assert.equal(clamped.borderAlpha, 0.45);
  assert.equal(clamped.elevation, 'elevated');
});

test('enforces strict theme precedence: user -> tenant -> apex', () => {
  const apexOnly = resolveEffectiveTheme({ apexPresetId: 'executive_slate' });
  assert.equal(apexOnly.source, 'apex');

  const withTenant = resolveEffectiveTheme({
    apexPresetId: 'executive_slate',
    tenantDefaults: { primary: '#0F766E' },
  });
  assert.equal(withTenant.source, 'tenant');
  assert.equal(withTenant.palette.primary, '#0F766E');

  const withUser = resolveEffectiveTheme({
    apexPresetId: 'executive_slate',
    tenantDefaults: { primary: '#0F766E' },
    userPreference: { presetId: 'nordic_frosted_light', customPrimary: '#1D4ED8' },
  });
  assert.equal(withUser.source, 'user');
  assert.equal(withUser.presetId, 'nordic_frosted_light');
  assert.equal(withUser.palette.primary, '#1D4ED8');
  assert.equal(withUser.isLight, true);
});

test('scopes user theme storage keys per tenant and user without collision', () => {
  const k1 = buildUserThemeStorageKey('wac', 'vendor_admin');
  const k2 = buildUserThemeStorageKey('wac', 'client_portal');
  const k3 = buildUserThemeStorageKey('acme', 'vendor_admin');
  assert.notEqual(k1, k2);
  assert.notEqual(k1, k3);
});

test('detects failing contrast ratios accurately', () => {
  const bad = evaluateWcagContrast('#EEEEEE', '#FFFFFF');
  assert.equal(bad.aaNormal, false);
  assert.equal(bad.level, 'Fail');
});
