import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildComplianceBundleJson,
  canRolesChat,
  createSeedChatThreads,
  isShareLinkValid,
  projectThreadsForRole,
  renderRedactedCommsTemplate,
  shouldDeliverDuringQuietHours,
  validateChatAttachmentFile,
  validateWebhookUrlClient,
} from './commsAndChat';

test('zero-knowledge chat firewall allows vendor pairs and blocks cross-party edges', () => {
  assert.equal(canRolesChat('vendor_admin', 'client_portal'), true);
  assert.equal(canRolesChat('vendor_admin', 'subcontractor_portal'), true);
  assert.equal(canRolesChat('vendor_admin', 'water_source_portal'), true);
  assert.equal(canRolesChat('vendor_admin', 'beneficiary_portal'), true);

  assert.equal(canRolesChat('client_portal', 'subcontractor_portal'), false);
  assert.equal(canRolesChat('client_portal', 'water_source_portal'), false);
  assert.equal(canRolesChat('subcontractor_portal', 'beneficiary_portal'), false);

  // Policy-gated client <-> beneficiary
  assert.equal(
    canRolesChat('client_portal', 'beneficiary_portal', {
      allowClientBeneficiary: false,
      sameClientScope: true,
    }),
    false,
  );
  assert.equal(
    canRolesChat('client_portal', 'beneficiary_portal', {
      allowClientBeneficiary: true,
      sameClientScope: true,
    }),
    true,
  );
});

test('projectThreadsForRole isolates tenant threads and redacts counterparty IDs', () => {
  const threads = createSeedChatThreads('wac', 'WAC');
  const clientView = projectThreadsForRole(threads, 'wac', 'client_portal');
  assert.equal(clientView.length, 1);
  assert.equal(clientView[0].roleB, 'client_portal');
  assert.equal(clientView[0].partyAId, 'redacted');

  const otherTenant = projectThreadsForRole(threads, 'other', 'vendor_admin');
  assert.equal(otherTenant.length, 0);
});

test('validateChatAttachmentFile enforces allowlist, blocked types, and size limits', () => {
  assert.equal(
    validateChatAttachmentFile({ name: 'seal.jpg', type: 'image/jpeg', size: 120_000 }).ok,
    true,
  );
  assert.equal(
    validateChatAttachmentFile({ name: 'clip.mp4', type: 'video/mp4', size: 20 * 1024 * 1024 }).ok,
    true,
  );
  assert.equal(
    validateChatAttachmentFile({ name: 'clip.mp4', type: 'video/mp4', size: 26 * 1024 * 1024 }).ok,
    false,
  );
  assert.equal(
    validateChatAttachmentFile({ name: 'exploit.svg', type: 'image/svg+xml', size: 1024 }).ok,
    false,
  );
  assert.equal(
    validateChatAttachmentFile({ name: 'macro.xlsm', type: 'application/vnd.ms-excel', size: 1024 }).ok,
    false,
  );
});

test('renderRedactedCommsTemplate strips confidential counterparty fields per role', () => {
  const ben = renderRedactedCommsTemplate({
    templateKey: 'dispatch_alert',
    recipientRole: 'beneficiary_portal',
    locale: 'ar',
    context: {
      ref: 'WB-2026-0142',
      volumeL: 10000,
      subcontractorName: 'Internal Fleet Co',
      subcontractorRate: 14.5,
      marginUsd: 6.5,
    },
  });
  assert.ok(ben.strippedFields.includes('subcontractorName'));
  assert.ok(ben.strippedFields.includes('subcontractorRate'));
  assert.ok(ben.strippedFields.includes('marginUsd'));
  assert.ok(!ben.body.includes('Internal Fleet Co'));

  const sub = renderRedactedCommsTemplate({
    templateKey: 'lab_approved',
    recipientRole: 'subcontractor_portal',
    locale: 'en',
    context: {
      ref: 'LAB-1',
      frcPpm: '0.35',
      clientName: 'Donor Agency',
      clientLtaRate: 21,
      clientBudgetCap: 150000,
    },
  });
  assert.ok(sub.strippedFields.includes('clientName'));
  assert.ok(sub.strippedFields.includes('clientLtaRate'));
  assert.ok(sub.strippedFields.includes('clientBudgetCap'));
});

test('validateWebhookUrlClient blocks http, loopback, private, and metadata hosts', () => {
  assert.equal(validateWebhookUrlClient('https://hooks.partner.org/wts').ok, true);
  assert.equal(validateWebhookUrlClient('http://hooks.partner.org/wts').ok, false);
  assert.equal(validateWebhookUrlClient('https://localhost/hook').ok, false);
  assert.equal(validateWebhookUrlClient('https://127.0.0.1/hook').ok, false);
  assert.equal(validateWebhookUrlClient('https://169.254.169.254/latest').ok, false);
  assert.equal(validateWebhookUrlClient('https://10.0.0.1/hook').ok, false);
  assert.equal(validateWebhookUrlClient('https://192.168.1.10/hook').ok, false);
});

test('quiet hours defers routine notices while urgent safety/CAPA always send now', () => {
  assert.equal(
    shouldDeliverDuringQuietHours({ quietHoursEnabled: true, isUrgentSafetyOrCapa: false }),
    'defer_digest',
  );
  assert.equal(
    shouldDeliverDuringQuietHours({ quietHoursEnabled: true, isUrgentSafetyOrCapa: true }),
    'send_now',
  );
});

test('isShareLinkValid enforces expiry, view limit, and revocation', () => {
  const base = {
    id: 'l1',
    tenantSlug: 'wac',
    artifactType: 'F-06' as const,
    artifactId: 'WB-1',
    token: 'tok',
    watermarkText: 'WAC',
    requiresPasscode: false,
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    maxViews: 2,
    viewCount: 0,
    createdByRole: 'vendor_admin' as const,
  };
  assert.equal(isShareLinkValid(base).ok, true);
  assert.equal(isShareLinkValid({ ...base, viewCount: 2 }).ok, false);
  assert.equal(isShareLinkValid({ ...base, revokedAt: new Date().toISOString() }).ok, false);
  assert.equal(
    isShareLinkValid({ ...base, expiresAt: new Date(Date.now() - 1000).toISOString() }).ok,
    false,
  );
});

test('buildComplianceBundleJson scopes threads strictly to actor role', () => {
  const threads = createSeedChatThreads('wac', 'WAC');
  const raw = buildComplianceBundleJson({ tenantSlug: 'wac', role: 'beneficiary_portal', threads });
  const parsed = JSON.parse(raw);
  assert.equal(parsed.threadCount, 1);
  assert.equal(parsed.roleScope, 'beneficiary_portal');
});
