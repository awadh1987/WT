import assert from 'node:assert/strict';
import test from 'node:test';
import {
  APEX_SEED_MEDIA,
  canActorManageMedia,
  exportThemeSlideManifest,
  parsePptxBytes,
  projectMediaForRole,
  sanitizeCtaUrl,
  validateAndImportManifest,
  validateClientMediaFile,
} from './mediaAndSlides';
function buildStoredZip(files: Array<{ name: string; data: Uint8Array }>): Uint8Array {
  const enc = new TextEncoder();
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;

  for (const f of files) {
    const nameBytes = enc.encode(f.name);
    const localHeader = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(localHeader.buffer);
    lv.setUint32(0, 0x04034b50, true); // local signature
    lv.setUint16(4, 20, true);
    lv.setUint16(8, 0, true); // method 0 = stored
    lv.setUint32(18, f.data.length, true); // comp size
    lv.setUint32(22, f.data.length, true); // uncomp size
    lv.setUint16(26, nameBytes.length, true);
    localHeader.set(nameBytes, 30);

    const central = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true); // central signature
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(10, 0, true); // method 0
    cv.setUint32(20, f.data.length, true);
    cv.setUint32(24, f.data.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);
    central.set(nameBytes, 46);

    localParts.push(localHeader, f.data);
    centralParts.push(central);
    offset += localHeader.length + f.data.length;
  }

  const centralSize = centralParts.reduce((s, p) => s + p.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, files.length, true);
  ev.setUint16(10, files.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);

  const total = offset + centralSize + eocd.length;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const part of [...localParts, ...centralParts, eocd]) {
    out.set(part, pos);
    pos += part.length;
  }
  return out;
}

test('blocks unsafe SVG, script URLs, and disallowed extensions', () => {
  const svgRes = validateClientMediaFile({
    name: 'banner.svg',
    type: 'image/svg+xml',
    size: 120,
    textPreview: '<svg><script>alert(1)</script></svg>',
  });
  assert.equal(svgRes.ok, false);
  assert.match(svgRes.error || '', /SVG/i);

  const exeRes = validateClientMediaFile({ name: 'drop.exe', type: 'application/octet-stream', size: 100 });
  assert.equal(exeRes.ok, false);

  assert.equal(sanitizeCtaUrl('javascript:alert(1)').ok, false);
  assert.equal(sanitizeCtaUrl('data:text/html,hi').ok, false);
  assert.equal(sanitizeCtaUrl('https://wts-ye.online').ok, true);
});

test('enforces apex vs vendor isolation for media management', () => {
  assert.equal(
    canActorManageMedia({
      actorRole: 'vendor_admin',
      actorTenantSlug: 'wac',
      targetScope: 'apex',
      targetTenantSlug: 'apex',
    }),
    false,
  );
  assert.equal(
    canActorManageMedia({
      actorRole: 'vendor_admin',
      actorTenantSlug: 'wac',
      targetScope: 'vendor',
      targetTenantSlug: 'other',
    }),
    false,
  );
  assert.equal(
    canActorManageMedia({
      actorRole: 'vendor_admin',
      actorTenantSlug: 'wac',
      targetScope: 'vendor',
      targetTenantSlug: 'wac',
    }),
    true,
  );
});

test('projects only published role-targeted redacted media to external portals', () => {
  const sample = [
    {
      ...APEX_SEED_MEDIA[0],
      id: 'v1',
      scope: 'vendor' as const,
      ownerTenantSlug: 'wac',
      targetRole: 'client_portal' as const,
      published: true,
      internalNotes: 'INTERNAL SECRET',
    },
    {
      ...APEX_SEED_MEDIA[0],
      id: 'v2',
      scope: 'vendor' as const,
      ownerTenantSlug: 'wac',
      targetRole: 'subcontractor_portal' as const,
      published: false,
      internalNotes: 'DRAFT',
    },
  ];
  const clientView = projectMediaForRole(sample, 'wac', 'client_portal');
  assert.equal(clientView.length, 1);
  assert.equal('internalNotes' in clientView[0], false);
});

test('parses valid .pptx safely and rejects macro/XXE archives', async () => {
  const enc = new TextEncoder();
  const safeZip = buildStoredZip([
    {
      name: 'ppt/slides/slide1.xml',
      data: enc.encode(
        '<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:t>Fleet Briefing</a:t><a:t>FRC verified</a:t></p:sld>',
      ),
    },
    {
      name: 'ppt/notesSlides/notesSlide1.xml',
      data: enc.encode('<p:notes><a:t>Presenter note text</a:t></p:notes>'),
    },
  ]);
  const parsed = await parsePptxBytes(safeZip);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.slides.length, 1);
  assert.equal(parsed.slides[0].title, 'Fleet Briefing');
  assert.match(parsed.slides[0].speakerNotes, /Presenter note text/);

  const macroZip = buildStoredZip([
    { name: 'ppt/vbaProject.bin', data: enc.encode('macro') },
    { name: 'ppt/slides/slide1.xml', data: enc.encode('<p:sld><a:t>Hi</a:t></p:sld>') },
  ]);
  const badMacro = await parsePptxBytes(macroZip);
  assert.equal(badMacro.ok, false);

  const xxeZip = buildStoredZip([
    {
      name: 'ppt/slides/slide1.xml',
      data: enc.encode('<!DOCTYPE foo [<!ENTITY x SYSTEM "file:///etc/passwd">]><p:sld/>'),
    },
  ]);
  const badXxe = await parsePptxBytes(xxeZip);
  assert.equal(badXxe.ok, false);
});

test('exports and validates slide manifest JSON with quarantine', () => {
  const manifest = exportThemeSlideManifest({
    tenantSlug: 'wac',
    theme: { presetId: 'maritime_glass', primary: '#0EA5E9' },
    assets: [
      { ...APEX_SEED_MEDIA[0], scope: 'vendor', ownerTenantSlug: 'wac', id: 's1' },
    ],
  });
  const imported = validateAndImportManifest(JSON.stringify(manifest), 'wac');
  assert.equal(imported.ok, true);
  assert.equal(imported.assets.length, 1);
  assert.equal(imported.quarantined.length, 0);

  const badManifest = validateAndImportManifest(
    JSON.stringify({
      theme: { presetId: 'fake_theme', primary: 'invalid' },
      slides: [{ titleEn: 'Bad', ctaUrl: 'javascript:alert(1)' }],
    }),
    'wac',
  );
  assert.equal(badManifest.ok, true);
  assert.equal(badManifest.assets.length, 0);
  assert.ok(badManifest.quarantined.length >= 2);
});
