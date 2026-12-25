import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  KeyRound,
  Palette,
  RotateCcw,
  ShieldCheck,
  User,
  X,
} from 'lucide-react';
import { useI18n } from '../i18n/I18nContext';
import { useProcessingFeedback } from '../context/ProcessingFeedbackContext';
import { formatApiError, useAsyncLock } from '../hooks/useAsyncLock';
import { ActionButton } from './ActionButton';
import {
  GlassElevation,
  THEME_PRESETS,
  THEME_PRESET_LIST,
  ThemePresetId,
  UserThemePreference,
  evaluateWcagContrast,
  isValidHexColor,
} from '../utils/themeSystem';
import {
  UserProfileRecord,
  evaluatePasswordStrength,
  sanitizeProfilePatch,
} from '../utils/userProfileAndAuth';
import {
  disableTotpMfaOnBackend,
  setupTotpMfaOnBackend,
  verifyTotpMfaOnBackend,
} from '../services/authService';

interface ProfileSecurityDrawerProps {
  open: boolean;
  onClose: () => void;
  profile: UserProfileRecord;
  mfaEnabled?: boolean;
  requireMfa?: boolean;
  onMfaStatusChange?: (enabled: boolean) => void;
  onSaveProfile: (next: UserProfileRecord) => void;
  themePref: UserThemePreference | null;
  tenantDefaultColors?: { primary: string; secondary: string; accent: string };
  onChangeThemePref: (next: UserThemePreference | null) => void;
  onAudit?: (action: string, resourceId: string, outcome: 'allowed' | 'denied', reason: string) => void;
  initialTab?: 'profile' | 'security' | 'theme';
}

export const ProfileSecurityDrawer: React.FC<ProfileSecurityDrawerProps> = ({
  open,
  onClose,
  profile,
  mfaEnabled = false,
  requireMfa = false,
  onMfaStatusChange,
  onSaveProfile,
  themePref,
  tenantDefaultColors,
  onChangeThemePref,
  onAudit,
  initialTab = 'profile',
}) => {
  const { locale, setLocale, t } = useI18n();
  const { runWithFeedback } = useProcessingFeedback();
  const { isLocked, runLocked } = useAsyncLock();
  const [tab, setTab] = useState<'profile' | 'security' | 'theme'>(initialTab);
  const [displayName, setDisplayName] = useState(profile.displayName);
  const [timezone, setTimezone] = useState(profile.timezone);
  const [avatarInitials, setAvatarInitials] = useState(profile.avatarInitials);
  const [notifEmail, setNotifEmail] = useState(profile.notifications.email);
  const [notifCapa, setNotifCapa] = useState(profile.notifications.capa);
  const [notifDelivery, setNotifDelivery] = useState(profile.notifications.delivery);
  const [quietHoursEnabled, setQuietHoursEnabled] = useState(
    Boolean(profile.notifications.quietHoursEnabled),
  );
  const [statusMsg, setStatusMsg] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  useEffect(() => {
    if (open) {
      setTab(initialTab);
      setStatusMsg(null);
      setDisplayName(profile.displayName);
      setTimezone(profile.timezone);
      setAvatarInitials(profile.avatarInitials);
      setForgotEmail(profile.email);
    }
  }, [open, initialTab, profile.displayName, profile.timezone, profile.avatarInitials, profile.email]);

  // Password & Security state
  const [currentPw, setCurrentPw] = useState('');
  const [newPw, setNewPw] = useState('');
  const [confirmPw, setConfirmPw] = useState('');
  const [signOutOthers, setSignOutOthers] = useState(true);
  const [forgotEmail, setForgotEmail] = useState(profile.email);
  const [forgotFeedback, setForgotFeedback] = useState<string | null>(null);

  // TOTP MFA state
  const [localMfaEnabled, setLocalMfaEnabled] = useState(mfaEnabled);
  const [mfaSetupSecret, setMfaSetupSecret] = useState('');
  const [mfaSetupUri, setMfaSetupUri] = useState('');
  const [mfaVerifyCode, setMfaVerifyCode] = useState('');
  const [mfaDisablePw, setMfaDisablePw] = useState('');

  useEffect(() => {
    setLocalMfaEnabled(mfaEnabled);
  }, [mfaEnabled]);

  const strength = useMemo(() => evaluatePasswordStrength(newPw), [newPw]);

  const activePresetId: ThemePresetId = themePref?.presetId || 'executive_slate';
  const activePreset = THEME_PRESETS[activePresetId];
  const effectivePrimary =
    themePref?.customPrimary || tenantDefaultColors?.primary || activePreset.palette.primary;
  const effectiveSecondary =
    themePref?.customSecondary || tenantDefaultColors?.secondary || activePreset.palette.secondary;
  const effectiveAccent =
    themePref?.customAccent || tenantDefaultColors?.accent || activePreset.palette.accent;
  const effectiveBlur = themePref?.glass?.blurPx ?? activePreset.glass.blurPx;
  const effectiveOpacity = themePref?.glass?.surfaceOpacity ?? activePreset.glass.surfaceOpacity;
  const effectiveBorder = themePref?.glass?.borderAlpha ?? activePreset.glass.borderAlpha;
  const effectiveElevation: GlassElevation =
    themePref?.glass?.elevation ?? activePreset.glass.elevation;

  const textContrast = useMemo(
    () => evaluateWcagContrast(activePreset.palette.text, activePreset.palette.card),
    [activePreset],
  );
  const primaryContrast = useMemo(
    () => evaluateWcagContrast('#FFFFFF', isValidHexColor(effectivePrimary) ? effectivePrimary : '#1B54B2'),
    [effectivePrimary],
  );

  if (!open) return null;

  const handleSaveProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    await runLocked('profile-save', async () => {
      setStatusMsg(null);
      const updated = sanitizeProfilePatch(profile, {
        displayName,
        timezone,
        avatarInitials,
        locale,
        notifications: {
          email: notifEmail,
          capa: notifCapa,
          delivery: notifDelivery,
          quietHoursEnabled,
        },
      });
      try {
        await runWithFeedback(
          async () => {
            const res = await fetch('/api/profile', {
              method: 'PUT',
              credentials: 'include',
              headers: {
                'Content-Type': 'application/json',
                Accept: 'application/json',
                'X-Requested-With': 'XMLHttpRequest',
              },
              body: JSON.stringify({
                display_name: updated.displayName,
                locale: updated.locale,
                timezone: updated.timezone,
                avatar_initials: updated.avatarInitials,
                notifications: updated.notifications,
                theme: themePref || undefined,
              }),
              signal: AbortSignal.timeout(12000),
            }).catch(() => null);
            if (res && !res.ok && res.status !== 401 && res.status !== 404) {
              const body = (await res.json().catch(() => ({}))) as { detail?: string; request_id?: string };
              throw new Error(formatApiError(res.status, body.detail, res.headers.get('x-request-id') || body.request_id));
            }
          },
          {
            label: t('feedback.saving'),
            mode: 'blocking',
            delayShowMs: 0,
            successMessage: locale === 'ar' ? 'تم حفظ الملف الشخصي' : 'Profile saved',
          },
        );
        onSaveProfile(updated);
        onAudit?.('profile.update', profile.userId, 'allowed', 'Updated user profile preferences.');
        setStatusMsg({
          kind: 'ok',
          text: locale === 'ar' ? 'تم حفظ الملف الشخصي بنجاح.' : 'Profile saved.',
        });
      } catch (err) {
        setStatusMsg({
          kind: 'err',
          text: err instanceof Error ? err.message : locale === 'ar' ? 'تعذر حفظ الملف الشخصي.' : 'Unable to save profile.',
        });
      }
    });
  };

  const handleChangePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setStatusMsg(null);
    if (!currentPw) {
      setStatusMsg({
        kind: 'err',
        text: locale === 'ar' ? 'أدخل كلمة المرور الحالية.' : 'Enter your current password.',
      });
      return;
    }
    if (!strength.valid) {
      onAudit?.('auth.password_change', profile.userId, 'denied', 'Weak password rejected.');
      setStatusMsg({
        kind: 'err',
        text:
          locale === 'ar'
            ? 'كلمة المرور الجديدة لا تستوفي شروط القوة المطلوبة.'
            : 'New password does not meet strong security requirements.',
      });
      return;
    }
    if (newPw !== confirmPw) {
      setStatusMsg({
        kind: 'err',
        text: locale === 'ar' ? 'تأكيد كلمة المرور غير متطابق.' : 'New password confirmation does not match.',
      });
      return;
    }
    if (newPw === currentPw) {
      setStatusMsg({
        kind: 'err',
        text:
          locale === 'ar'
            ? 'يجب أن تختلف كلمة المرور الجديدة عن الحالية.'
            : 'New password must differ from current password.',
      });
      return;
    }
    await runLocked('profile-change-pw', async () => {
      try {
        await runWithFeedback(
          async () => {
            const res = await fetch('/api/auth/change-password', {
              method: 'POST',
              credentials: 'include',
              headers: {
                'Content-Type': 'application/json',
                Accept: 'application/json',
                'X-Requested-With': 'XMLHttpRequest',
              },
              body: JSON.stringify({
                current_password: currentPw,
                new_password: newPw,
                sign_out_other_devices: signOutOthers,
              }),
              signal: AbortSignal.timeout(12000),
            });
            if (!res.ok) {
              const body = (await res.json().catch(() => ({}))) as { detail?: string; request_id?: string };
              throw new Error(formatApiError(res.status, body.detail, res.headers.get('x-request-id') || body.request_id));
            }
          },
          {
            label: t('feedback.saving'),
            mode: 'blocking',
            delayShowMs: 0,
            successMessage: locale === 'ar' ? 'تم تحديث كلمة المرور' : 'Password updated',
          },
        );
        const nextProfile: UserProfileRecord = {
          ...profile,
          sessionVersion: profile.sessionVersion + (signOutOthers ? 1 : 0),
          updatedAt: new Date().toISOString(),
        };
        onSaveProfile(nextProfile);
        onAudit?.(
          'auth.password_change',
          profile.userId,
          'allowed',
          `Password rotated (revoked_other_sessions=${signOutOthers}).`,
        );
        setCurrentPw('');
        setNewPw('');
        setConfirmPw('');
        setStatusMsg({
          kind: 'ok',
          text: signOutOthers
            ? locale === 'ar'
              ? 'تم تحديث كلمة المرور وإلغاء الجلسات الأخرى.'
              : 'Password updated and other device sessions signed out.'
            : locale === 'ar'
              ? 'تم تحديث كلمة المرور.'
              : 'Password updated.',
        });
      } catch (err) {
        setStatusMsg({
          kind: 'err',
          text: err instanceof Error ? err.message : locale === 'ar' ? 'تعذر تحديث كلمة المرور.' : 'Unable to update password.',
        });
      }
    });
  };

  const handleRequestReset = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanEmail = forgotEmail.trim();
    if (!cleanEmail || !cleanEmail.includes('@')) {
      setStatusMsg({
        kind: 'err',
        text: locale === 'ar' ? 'أدخل بريداً إلكترونياً صالحاً.' : 'Enter a valid email address.',
      });
      return;
    }
    await runLocked('profile-reset-req', async () => {
      await runWithFeedback(
        async () => {
          await fetch('/api/auth/forgot-password', {
            method: 'POST',
            credentials: 'include',
            headers: {
              'Content-Type': 'application/json',
              Accept: 'application/json',
              'X-Requested-With': 'XMLHttpRequest',
            },
            body: JSON.stringify({ email: cleanEmail }),
            signal: AbortSignal.timeout(12000),
          }).catch(() => null);
        },
        {
          label: t('feedback.processing'),
          mode: 'subtle',
          delayShowMs: 100,
        },
      );
      onAudit?.('auth.password_reset_request', profile.userId, 'allowed', 'Non-enumerating reset request.');
      setForgotFeedback(
        locale === 'ar'
          ? 'إذا كان البريد الإلكتروني مسجلاً في مساحة العمل هذه، فسيتم إرسال رابط إعادة تعيين صالح لمرة واحدة (30 دقيقة).'
          : 'If an account matches that email on this workspace, a single-use reset link (30 min TTL) has been issued.',
      );
    });
  };

  const patchTheme = (patch: Partial<UserThemePreference>) => {
    onChangeThemePref({
      ...(themePref || { presetId: activePresetId }),
      ...patch,
    });
  };

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-slate-950/65 backdrop-blur-sm">
      <div className="glass-panel flex h-full w-full max-w-lg flex-col overflow-hidden border-s border-slate-700/80 shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-slate-800 px-5 py-4">
          <div className="flex items-center gap-3">
            <div
              className="flex h-10 w-10 items-center justify-center rounded-xl text-sm font-bold text-white"
              style={{ backgroundColor: effectivePrimary }}
            >
              {profile.avatarInitials || 'U'}
            </div>
            <div>
              <h3 className="text-sm font-semibold text-white">{profile.displayName}</h3>
              <p className="dir-ltr text-[11px] text-slate-400">
                {profile.role} · {profile.tenantSlug}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close profile drawer"
            className="rounded-lg border border-slate-700/80 p-1.5 text-slate-300 hover:bg-slate-800"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Tabs */}
        <div className="flex border-b border-slate-800 px-3 pt-2">
          {[
            { id: 'profile' as const, label: locale === 'ar' ? 'الملف' : 'Profile', icon: User },
            { id: 'security' as const, label: locale === 'ar' ? 'كلمة المرور' : 'Security', icon: KeyRound },
            { id: 'theme' as const, label: locale === 'ar' ? 'المظهر والزجاج' : 'Theme & Glass', icon: Palette },
          ].map((item) => {
            const Icon = item.icon;
            const active = tab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => {
                  setTab(item.id);
                  setStatusMsg(null);
                }}
                className={`inline-flex items-center gap-1.5 border-b-2 px-3 py-2 text-xs font-medium transition ${
                  active
                    ? 'border-teal-400 text-teal-300'
                    : 'border-transparent text-slate-400 hover:text-slate-200'
                }`}
              >
                <Icon className="h-3.5 w-3.5" />
                {item.label}
              </button>
            );
          })}
        </div>

        {/* Content */}
        <div className="flex-1 overflow-y-auto p-5">
          {statusMsg && (
            <div
              className={`mb-4 flex items-start gap-2 rounded-lg border px-3 py-2 text-xs ${
                statusMsg.kind === 'ok'
                  ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-200'
                  : 'border-rose-500/40 bg-rose-500/10 text-rose-200'
              }`}
            >
              {statusMsg.kind === 'ok' ? (
                <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              ) : (
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              )}
              <span>{statusMsg.text}</span>
            </div>
          )}

          {tab === 'profile' && (
            <form onSubmit={handleSaveProfile} className="space-y-4">
              <div>
                <label className="mb-1 block text-xs font-medium text-slate-300">
                  {locale === 'ar' ? 'الاسم المعروض' : 'Display Name'}
                </label>
                <input
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  className="w-full rounded-lg border border-slate-700 bg-slate-950/70 px-3 py-2 text-sm text-white"
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="mb-1 block text-xs font-medium text-slate-300">
                    {locale === 'ar' ? 'الأحرف الأولى' : 'Avatar Initials'}
                  </label>
                  <input
                    maxLength={3}
                    value={avatarInitials}
                    onChange={(e) => setAvatarInitials(e.target.value.toUpperCase())}
                    className="dir-ltr w-full rounded-lg border border-slate-700 bg-slate-950/70 px-3 py-2 text-sm text-white"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-xs font-medium text-slate-300">
                    {locale === 'ar' ? 'اللغة المفضلة' : 'Language'}
                  </label>
                  <select
                    value={locale}
                    onChange={(e) => setLocale(e.target.value as 'en' | 'ar')}
                    className="w-full rounded-lg border border-slate-700 bg-slate-950/70 px-3 py-2 text-sm text-white"
                  >
                    <option value="en">English (LTR)</option>
                    <option value="ar">العربية (RTL)</option>
                  </select>
                </div>
              </div>

              <div>
                <label className="mb-1 block text-xs font-medium text-slate-300">
                  {locale === 'ar' ? 'المنطقة الزمنية' : 'Timezone'}
                </label>
                <select
                  value={timezone}
                  onChange={(e) => setTimezone(e.target.value)}
                  className="dir-ltr w-full rounded-lg border border-slate-700 bg-slate-950/70 px-3 py-2 text-sm text-white"
                >
                  <option value="Asia/Aden">Asia/Aden (UTC+3)</option>
                  <option value="Asia/Riyadh">Asia/Riyadh (UTC+3)</option>
                  <option value="UTC">UTC</option>
                  <option value="Europe/London">Europe/London</option>
                </select>
              </div>

              <div className="space-y-2 rounded-xl border border-slate-800 bg-slate-950/40 p-3">
                <div className="text-xs font-semibold text-slate-200">
                  {locale === 'ar' ? 'تفضيلات الإشعارات' : 'Notification Preferences'}
                </div>
                {[
                  {
                    label: locale === 'ar' ? 'ملخصات البريد الإلكتروني' : 'Email digests',
                    checked: notifEmail,
                    set: setNotifEmail,
                  },
                  {
                    label: locale === 'ar' ? 'تنبيهات الجودة والتصحيح (CAPA)' : 'Quality & CAPA alerts',
                    checked: notifCapa,
                    set: setNotifCapa,
                  },
                  {
                    label: locale === 'ar' ? 'تحديثات التسليم وسندات الشحن' : 'Delivery & waybill updates',
                    checked: notifDelivery,
                    set: setNotifDelivery,
                  },
                  {
                    label:
                      locale === 'ar'
                        ? 'ساعات الهدوء ووضع الملخص'
                        : 'Quiet hours & digest mode',
                    checked: quietHoursEnabled,
                    set: setQuietHoursEnabled,
                  },
                ].map((opt) => (
                  <label key={opt.label} className="flex items-center justify-between text-xs text-slate-300">
                    <span>{opt.label}</span>
                    <input
                      type="checkbox"
                      checked={opt.checked}
                      onChange={(e) => opt.set(e.target.checked)}
                      className="h-4 w-4 accent-teal-500"
                    />
                  </label>
                ))}
                <p className="pt-1 text-[10px] text-slate-400">
                  {locale === 'ar'
                    ? 'تنبيهات السلامة والجودة و CAPA تتجاوز ساعات الهدوء دائماً وتصل فوراً.'
                    : 'Urgent safety, water quality, and CAPA alerts always bypass quiet hours.'}
                </p>
              </div>

              {/* Read-only role & scope badge (no hidden counterparty IDs) */}
              <div className="rounded-xl border border-slate-800 bg-slate-950/40 p-3 text-xs text-slate-400">
                <div className="mb-1 flex items-center gap-1.5 font-medium text-slate-200">
                  <ShieldCheck className="h-3.5 w-3.5 text-teal-400" />
                  {locale === 'ar' ? 'نطاق الدور (للقراءة فقط)' : 'Assigned Scope (Read-Only)'}
                </div>
                <div className="dir-ltr flex flex-wrap gap-2 pt-1">
                  <span className="rounded border border-slate-700 bg-slate-900 px-2 py-0.5 text-[11px] text-slate-200">
                    {profile.role}
                  </span>
                  <span className="rounded border border-slate-700 bg-slate-900 px-2 py-0.5 text-[11px] text-slate-300">
                    session v{profile.sessionVersion}
                  </span>
                </div>
              </div>

              <ActionButton
                type="submit"
                loading={isLocked('profile-save')}
                className="w-full rounded-lg bg-teal-600 py-2 text-xs font-semibold text-white transition hover:bg-teal-500"
              >
                {locale === 'ar' ? 'حفظ التغييرات' : 'Save Profile'}
              </ActionButton>
            </form>
          )}

          {tab === 'security' && (
            <div className="space-y-6">
              <form onSubmit={handleChangePassword} className="space-y-3">
                <h4 className="text-xs font-semibold uppercase tracking-wider text-slate-300">
                  {locale === 'ar' ? 'تغيير كلمة المرور' : 'Change Password'}
                </h4>
                <input
                  type="password"
                  value={currentPw}
                  onChange={(e) => setCurrentPw(e.target.value)}
                  placeholder={locale === 'ar' ? 'كلمة المرور الحالية' : 'Current password'}
                  className="w-full rounded-lg border border-slate-700 bg-slate-950/70 px-3 py-2 text-sm text-white"
                />
                <input
                  type="password"
                  value={newPw}
                  onChange={(e) => setNewPw(e.target.value)}
                  placeholder={locale === 'ar' ? 'كلمة المرور الجديدة' : 'New strong password'}
                  className="w-full rounded-lg border border-slate-700 bg-slate-950/70 px-3 py-2 text-sm text-white"
                />
                <div className="space-y-1.5">
                  <div className="flex items-center gap-1">
                    {[1, 2, 3, 4, 5].map((i) => (
                      <div
                        key={i}
                        className={`h-1.5 flex-1 rounded-full ${
                          i <= strength.score
                            ? strength.label === 'strong'
                              ? 'bg-emerald-400'
                              : strength.label === 'fair'
                                ? 'bg-amber-400'
                                : 'bg-rose-400'
                            : 'bg-slate-800'
                        }`}
                      />
                    ))}
                  </div>
                  <p className="text-[11px] text-slate-400">
                    {locale === 'ar'
                      ? '10 أحرف على الأقل: حرف كبير، صغير، رقم، ورمز.'
                      : 'Min 10 chars: uppercase, lowercase, number, and symbol.'}
                  </p>
                </div>
                <input
                  type="password"
                  value={confirmPw}
                  onChange={(e) => setConfirmPw(e.target.value)}
                  placeholder={locale === 'ar' ? 'تأكيد كلمة المرور الجديدة' : 'Confirm new password'}
                  className="w-full rounded-lg border border-slate-700 bg-slate-950/70 px-3 py-2 text-sm text-white"
                />
                <label className="flex items-center gap-2 text-xs text-slate-300">
                  <input
                    type="checkbox"
                    checked={signOutOthers}
                    onChange={(e) => setSignOutOthers(e.target.checked)}
                    className="h-4 w-4 accent-teal-500"
                  />
                  {locale === 'ar' ? 'تسجيل الخروج من جميع الأجهزة الأخرى' : 'Sign out other active devices'}
                </label>
                <ActionButton
                  type="submit"
                  loading={isLocked('profile-change-pw')}
                  className="w-full rounded-lg bg-teal-600 py-2 text-xs font-semibold text-white hover:bg-teal-500"
                >
                  {locale === 'ar' ? 'تحديث كلمة المرور' : 'Update Password'}
                </ActionButton>
              </form>

              <div className="space-y-3 border-t border-slate-800 pt-5">
                <h4 className="text-xs font-semibold uppercase tracking-wider text-slate-300">
                  {t('auth.mfaSectionTitle')}
                </h4>
                <p className="text-xs text-slate-400">
                  {localMfaEnabled ? t('auth.mfaStatusEnabled') : t('auth.mfaStatusDisabled')}
                </p>
                {requireMfa && (
                  <p className="text-[11px] text-amber-300">{t('auth.mfaRequiredNotice')}</p>
                )}

                {!localMfaEnabled ? (
                  mfaSetupSecret ? (
                    <div className="space-y-3 rounded-lg border border-slate-700 bg-slate-950/60 p-3 text-xs">
                      <p className="text-slate-300">{t('auth.mfaScanHint')}</p>
                      <div className="space-y-1.5">
                        <code className="block rounded bg-slate-900 px-2.5 py-1.5 font-mono text-sky-300 dir-ltr">
                          {mfaSetupSecret}
                        </code>
                        {mfaSetupUri && (
                          <code className="block rounded bg-slate-900 px-2.5 py-1.5 font-mono text-[10px] text-slate-400 break-all dir-ltr">
                            {mfaSetupUri}
                          </code>
                        )}
                      </div>
                      <input
                        type="text"
                        inputMode="numeric"
                        maxLength={6}
                        dir="ltr"
                        value={mfaVerifyCode}
                        onChange={(e) => setMfaVerifyCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                        placeholder="123456"
                        className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm font-mono text-white"
                      />
                      <ActionButton
                        type="button"
                        loading={isLocked('mfa-verify')}
                        onClick={() => {
                          void runLocked('mfa-verify', async () => {
                            setStatusMsg(null);
                            const res = await verifyTotpMfaOnBackend({
                              secret: mfaSetupSecret,
                              code: mfaVerifyCode,
                            });
                            if (res.ok) {
                              setLocalMfaEnabled(true);
                              setMfaSetupSecret('');
                              setMfaSetupUri('');
                              setMfaVerifyCode('');
                              onMfaStatusChange?.(true);
                              setStatusMsg({ kind: 'ok', text: t('auth.mfaStatusEnabled') });
                            } else {
                              setStatusMsg({ kind: 'err', text: res.error ?? t('feedback.error') });
                            }
                          });
                        }}
                        className="w-full rounded-lg bg-emerald-600 py-2 text-xs font-semibold text-white hover:bg-emerald-500"
                      >
                        {t('auth.mfaVerifyBtn')}
                      </ActionButton>
                    </div>
                  ) : (
                    <ActionButton
                      type="button"
                      loading={isLocked('mfa-setup')}
                      onClick={() => {
                        void runLocked('mfa-setup', async () => {
                          setStatusMsg(null);
                          const res = await setupTotpMfaOnBackend();
                          if (res.ok && res.secret) {
                            setMfaSetupSecret(res.secret);
                            setMfaSetupUri(res.otpauthUri || '');
                          } else {
                            setStatusMsg({ kind: 'err', text: res.error ?? t('feedback.error') });
                          }
                        });
                      }}
                      className="w-full rounded-lg border border-teal-700/80 bg-teal-950/40 py-2 text-xs font-semibold text-teal-200 hover:bg-teal-900/50"
                    >
                      {t('auth.mfaStartSetup')}
                    </ActionButton>
                  )
                ) : !requireMfa ? (
                  <div className="space-y-2">
                    <input
                      type="password"
                      dir="ltr"
                      value={mfaDisablePw}
                      onChange={(e) => setMfaDisablePw(e.target.value)}
                      placeholder={locale === 'ar' ? 'كلمة المرور الحالية لتأكيد التعطيل' : 'Current password to disable MFA'}
                      className="w-full rounded-lg border border-slate-700 bg-slate-950/70 px-3 py-2 text-sm text-white"
                    />
                    <ActionButton
                      type="button"
                      loading={isLocked('mfa-disable')}
                      onClick={() => {
                        void runLocked('mfa-disable', async () => {
                          setStatusMsg(null);
                          const res = await disableTotpMfaOnBackend(mfaDisablePw);
                          if (res.ok) {
                            setLocalMfaEnabled(false);
                            setMfaDisablePw('');
                            onMfaStatusChange?.(false);
                            setStatusMsg({ kind: 'ok', text: t('auth.mfaStatusDisabled') });
                          } else {
                            setStatusMsg({ kind: 'err', text: res.error ?? t('feedback.error') });
                          }
                        });
                      }}
                      className="w-full rounded-lg border border-rose-800/80 bg-rose-950/40 py-2 text-xs font-semibold text-rose-200 hover:bg-rose-900/50"
                    >
                      {t('auth.mfaDisableBtn')}
                    </ActionButton>
                  </div>
                ) : null}
              </div>

              <form
                onSubmit={handleRequestReset}
                className="space-y-3 border-t border-slate-800 pt-5"
              >
                <h4 className="text-xs font-semibold uppercase tracking-wider text-slate-300">
                  {locale === 'ar' ? 'طلب رابط إعادة تعيين (آمن)' : 'Self-Service Reset Link'}
                </h4>
                <input
                  type="email"
                  value={forgotEmail}
                  onChange={(e) => setForgotEmail(e.target.value)}
                  className="dir-ltr w-full rounded-lg border border-slate-700 bg-slate-950/70 px-3 py-2 text-sm text-white"
                />
                <ActionButton
                  type="submit"
                  loading={isLocked('profile-reset-req')}
                  className="w-full rounded-lg border border-slate-600 bg-slate-900 py-2 text-xs font-semibold text-slate-100 hover:bg-slate-800"
                >
                  {locale === 'ar' ? 'إرسال رابط إعادة التعيين' : 'Send Single-Use Reset Link'}
                </ActionButton>
                {forgotFeedback && (
                  <p className="rounded-lg border border-sky-500/30 bg-sky-500/10 p-2.5 text-[11px] text-sky-200">
                    {forgotFeedback}
                  </p>
                )}
              </form>
            </div>
          )}

          {tab === 'theme' && (
            <div className="space-y-5">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold text-slate-200">
                  {locale === 'ar' ? 'الأنماط الجاهزة' : 'Presets (Scoped to Your Account)'}
                </span>
                <button
                  type="button"
                  onClick={() => onChangeThemePref(null)}
                  className="inline-flex items-center gap-1 rounded-md border border-slate-700 px-2 py-1 text-[11px] text-slate-300 hover:bg-slate-800"
                >
                  <RotateCcw className="h-3 w-3" />
                  {locale === 'ar' ? 'استعادة الافتراضي' : 'Reset Default'}
                </button>
              </div>

              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                {THEME_PRESET_LIST.map((preset) => {
                  const selected = activePresetId === preset.id;
                  return (
                    <button
                      key={preset.id}
                      type="button"
                      onClick={() =>
                        onChangeThemePref({
                          presetId: preset.id,
                          glass: { ...preset.glass },
                        })
                      }
                      className={`rounded-xl border p-3 text-start transition ${
                        selected
                          ? 'border-teal-400 bg-teal-500/10'
                          : 'border-slate-800 bg-slate-950/50 hover:border-slate-600'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-semibold text-white">
                          {locale === 'ar' ? preset.labelAr : preset.labelEn}
                        </span>
                        <div className="flex items-center gap-1">
                          <span
                            className="h-3 w-3 rounded-full border border-white/20"
                            style={{ backgroundColor: preset.palette.primary }}
                          />
                          <span
                            className="h-3 w-3 rounded-full border border-white/20"
                            style={{ backgroundColor: preset.palette.accent }}
                          />
                        </div>
                      </div>
                      <p className="mt-1 text-[11px] text-slate-400">
                        {locale === 'ar' ? preset.descriptionAr : preset.descriptionEn}
                      </p>
                    </button>
                  );
                })}
              </div>

              {/* Glass Controls */}
              <div className="space-y-3 rounded-xl border border-slate-800 bg-slate-950/40 p-3.5">
                <div className="text-xs font-semibold text-slate-200">
                  {locale === 'ar' ? 'إعدادات الزجاج الشفاف' : 'Glass Surface Controls'}
                </div>
                <label className="block text-[11px] text-slate-300">
                  <div className="mb-1 flex justify-between">
                    <span>{locale === 'ar' ? 'ضبابية الخلفية' : 'Backdrop Blur'}</span>
                    <span className="tabular-nums">{effectiveBlur}px</span>
                  </div>
                  <input
                    type="range"
                    min={0}
                    max={24}
                    value={effectiveBlur}
                    onChange={(e) =>
                      patchTheme({
                        glass: {
                          blurPx: Number(e.target.value),
                          surfaceOpacity: effectiveOpacity,
                          borderAlpha: effectiveBorder,
                          elevation: effectiveElevation,
                        },
                      })
                    }
                    className="w-full accent-teal-500"
                  />
                </label>

                <label className="block text-[11px] text-slate-300">
                  <div className="mb-1 flex justify-between">
                    <span>{locale === 'ar' ? 'شفافية اللوح' : 'Surface Opacity'}</span>
                    <span className="tabular-nums">{Math.round(effectiveOpacity * 100)}%</span>
                  </div>
                  <input
                    type="range"
                    min={42}
                    max={100}
                    value={Math.round(effectiveOpacity * 100)}
                    onChange={(e) =>
                      patchTheme({
                        glass: {
                          blurPx: effectiveBlur,
                          surfaceOpacity: Number(e.target.value) / 100,
                          borderAlpha: effectiveBorder,
                          elevation: effectiveElevation,
                        },
                      })
                    }
                    className="w-full accent-teal-500"
                  />
                </label>

                <div className="flex items-center justify-between gap-2 pt-1">
                  <span className="text-[11px] text-slate-300">
                    {locale === 'ar' ? 'مستوى الارتفاع' : 'Elevation'}
                  </span>
                  <div className="flex gap-1">
                    {(['flat', 'soft', 'elevated'] as GlassElevation[]).map((lvl) => (
                      <button
                        key={lvl}
                        type="button"
                        onClick={() =>
                          patchTheme({
                            glass: {
                              blurPx: effectiveBlur,
                              surfaceOpacity: effectiveOpacity,
                              borderAlpha: effectiveBorder,
                              elevation: lvl,
                            },
                          })
                        }
                        className={`rounded-md border px-2 py-1 text-[11px] capitalize ${
                          effectiveElevation === lvl
                            ? 'border-teal-400 bg-teal-500/20 text-teal-200'
                            : 'border-slate-700 text-slate-400 hover:bg-slate-800'
                        }`}
                      >
                        {lvl}
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              {/* Personal Swatches */}
              <div className="space-y-2.5 rounded-xl border border-slate-800 bg-slate-950/40 p-3.5">
                <div className="text-xs font-semibold text-slate-200">
                  {locale === 'ar' ? 'الألوان الشخصية' : 'Custom Brand Swatches'}
                </div>
                <div className="grid grid-cols-3 gap-2">
                  {[
                    { key: 'customPrimary' as const, label: locale === 'ar' ? 'أساسي' : 'Primary', val: effectivePrimary },
                    { key: 'customSecondary' as const, label: locale === 'ar' ? 'ثانوي' : 'Secondary', val: effectiveSecondary },
                    { key: 'customAccent' as const, label: locale === 'ar' ? 'تمييز' : 'Accent', val: effectiveAccent },
                  ].map((sw) => (
                    <label key={sw.key} className="space-y-1 text-[11px] text-slate-300">
                      <span>{sw.label}</span>
                      <div className="flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-900 p-1">
                        <input
                          type="color"
                          value={isValidHexColor(sw.val) ? sw.val : '#1B54B2'}
                          onChange={(e) => patchTheme({ [sw.key]: e.target.value.toUpperCase() })}
                          className="h-6 w-6 cursor-pointer rounded border-0 bg-transparent"
                        />
                        <span className="dir-ltr tabular-nums text-[10px] text-slate-300">{sw.val}</span>
                      </div>
                    </label>
                  ))}
                </div>
              </div>

              {/* Live WCAG Contrast Checker */}
              <div className="rounded-xl border border-slate-800 bg-slate-950/50 p-3.5 text-xs">
                <div className="mb-2 font-semibold text-slate-200">
                  {locale === 'ar' ? 'فاحص التباين WCAG المباشر' : 'Live WCAG AA/AAA Contrast Checker'}
                </div>
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between">
                    <span className="text-slate-400">
                      {locale === 'ar' ? 'تباين النص على البطاقة' : 'Card Text / Surface'}
                    </span>
                    <span
                      className={`tabular-nums rounded px-2 py-0.5 text-[11px] font-semibold ${
                        textContrast.aaNormal
                          ? 'bg-emerald-500/15 text-emerald-300'
                          : 'bg-amber-500/20 text-amber-200'
                      }`}
                    >
                      {textContrast.ratio}:1 · {textContrast.level}
                    </span>
                  </div>
                  <div className="flex items-center justify-between">
                    <span className="text-slate-400">
                      {locale === 'ar' ? 'تباين الزر الأساسي' : 'White / Primary Button'}
                    </span>
                    <span
                      className={`tabular-nums rounded px-2 py-0.5 text-[11px] font-semibold ${
                        primaryContrast.aaNormal
                          ? 'bg-emerald-500/15 text-emerald-300'
                          : 'bg-rose-500/20 text-rose-200'
                      }`}
                    >
                      {primaryContrast.ratio}:1 · {primaryContrast.level}
                    </span>
                  </div>
                  {!primaryContrast.aaNormal && (
                    <p className="pt-1 text-[11px] text-amber-300">
                      {locale === 'ar'
                        ? 'تنبيه: اللون الأساسي فاتح جداً لنص أبيض — اختر درجة أغمق لوضوح أفضل.'
                        : 'Warning: Primary color has low contrast with white text — choose a darker shade.'}
                    </p>
                  )}
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
