import assert from 'node:assert/strict';
import test from 'node:test';
import {
  RESET_MAX_REQUESTS,
  RESET_TOKEN_TTL_MS,
  createResetManager,
  evaluatePasswordStrength,
  sanitizeProfilePatch,
} from './userProfileAndAuth';

test('evaluates strong password policy strictly', () => {
  assert.equal(evaluatePasswordStrength('weak').valid, false);
  assert.equal(evaluatePasswordStrength('NoSymbol1234').valid, false);
  assert.equal(evaluatePasswordStrength('ValidPass!123').valid, true);
});

test('sanitizes profile updates and preserves read-only role/scope', () => {
  const patched = sanitizeProfilePatch(
    {
      userId: 'u1',
      tenantSlug: 'wac',
      role: 'client_portal',
      displayName: 'Old Name',
      email: 'c@wac.wts-ye.online',
      locale: 'en',
      timezone: 'Asia/Aden',
      avatarInitials: 'ON',
      notifications: { email: true, capa: true, delivery: true },
      sessionVersion: 1,
      updatedAt: '',
    },
    { displayName: '<b>Nadia Ali</b>', locale: 'ar', avatarInitials: 'na' },
  );
  assert.equal(patched.displayName, 'Nadia Ali');
  assert.equal(patched.locale, 'ar');
  assert.equal(patched.avatarInitials, 'NA');
  assert.equal(patched.role, 'client_portal');
});

test('password reset manager enforces non-enumeration, host binding, expiry, replay, and rate limit', () => {
  const mgr = createResetManager();
  const baseNow = 1_700_000_000_000;

  const unknown = mgr.requestReset({
    tenantSlug: 'wac',
    host: 'c-who.wac.wts-ye.online',
    email: 'missing@wts-ye.online',
    knownEmails: ['c@wac.wts-ye.online'],
    nowMs: baseNow,
  });
  const known = mgr.requestReset({
    tenantSlug: 'wac',
    host: 'c-who.wac.wts-ye.online',
    email: 'c@wac.wts-ye.online',
    knownEmails: ['c@wac.wts-ye.online'],
    nowMs: baseNow,
  });
  assert.equal(unknown.message, known.message);
  assert.equal(unknown.issuedRecord, undefined);
  assert.ok(known.issuedRecord);

  // Wrong host blocked
  const crossHost = mgr.confirmReset({
    tenantSlug: 'wac',
    host: 'evil.wts-ye.online',
    token: known.issuedRecord!.token,
    newPassword: 'StrongPassword!9',
    nowMs: baseNow + 1000,
  });
  assert.equal(crossHost.status, 403);

  // Expired blocked
  const expired = mgr.confirmReset({
    tenantSlug: 'wac',
    host: 'c-who.wac.wts-ye.online',
    token: known.issuedRecord!.token,
    newPassword: 'StrongPassword!9',
    nowMs: baseNow + RESET_TOKEN_TTL_MS + 1000,
  });
  assert.equal(expired.status, 410);

  // Valid single-use confirm
  const ok = mgr.confirmReset({
    tenantSlug: 'wac',
    host: 'c-who.wac.wts-ye.online',
    token: known.issuedRecord!.token,
    newPassword: 'StrongPassword!9',
    nowMs: baseNow + 5000,
  });
  assert.equal(ok.ok, true);

  // Replay blocked
  const replay = mgr.confirmReset({
    tenantSlug: 'wac',
    host: 'c-who.wac.wts-ye.online',
    token: known.issuedRecord!.token,
    newPassword: 'AnotherStrong!8',
    nowMs: baseNow + 6000,
  });
  assert.equal(replay.status, 409);

  // Rate limit triggers after RESET_MAX_REQUESTS
  for (let i = 0; i < RESET_MAX_REQUESTS; i++) {
    mgr.requestReset({
      tenantSlug: 'wac',
      host: 'c-who.wac.wts-ye.online',
      email: 'flood@wts-ye.online',
      knownEmails: [],
      nowMs: baseNow + i,
    });
  }
  const limited = mgr.requestReset({
    tenantSlug: 'wac',
    host: 'c-who.wac.wts-ye.online',
    email: 'flood@wts-ye.online',
    knownEmails: [],
    nowMs: baseNow + 100,
  });
  assert.equal(limited.ok, false);
  assert.equal(limited.rateLimited, true);
});
