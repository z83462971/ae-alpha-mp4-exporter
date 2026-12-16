'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');

const depManager = require(path.join(__dirname, '..', 'plugin', 'client', 'js', 'dependency-manager.js'));
const ffmpegLocator = require(path.join(__dirname, '..', 'plugin', 'client', 'js', 'ffmpeg-locator.js'));

async function main() {
  const extRoot = path.join(__dirname, '..', 'plugin');
  const clientDir = path.join(extRoot, 'client');

  // 1. Validate dependencies.json config for all major desktop platforms & default domestic mirrors
  const cfg = depManager.loadDependencyConfig(clientDir);
  assert.ok(Array.isArray(cfg.defaultMirrors) && cfg.defaultMirrors.length >= 2, 'Should define default domestic mirrors');
  assert.ok(cfg.ffmpeg && cfg.ffmpeg.targets);
  for (const key of ['darwin-arm64', 'darwin-x64', 'win32-x64']) {
    const t = cfg.ffmpeg.targets[key];
    assert.ok(t && t.url && t.url.startsWith('https://'), `Missing target URL for ${key}`);
    assert.strictEqual(t.format, 'gz');
  }

  // 2. Validate managed bin path is in candidate list
  const candidates = ffmpegLocator.getCandidatePaths(extRoot, '');
  assert.ok(
    candidates.some((c) => c.source === 'managed' && c.path === ffmpegLocator.getManagedFfmpegPath()),
    'Managed FFmpeg path must be in candidate lookup chain'
  );

  // 3. Full diagnostics with mocked AE checkEnvironment
  const diagTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-dep-diag-'));
  const diag = await depManager.runFullDiagnostics({
    extensionRoot: extRoot,
    clientDir,
    customFfmpegPath: '',
    managedBinDir: diagTmpDir,
    checkAEEnvironment: async () => ({
      ok: true,
      appVersion: '24.6.0',
      locale: 'zh_CN',
      hasProject: true,
      hasAlphaTemplate: true,
      matchedTemplate: '高质量（带 Alpha）',
      templateCount: 12,
      status: 'checked'
    })
  });
  fs.rmSync(diagTmpDir, { recursive: true, force: true });

  assert.strictEqual(diag.items.length, 4);
  const aeItem = diag.items.find((i) => i.id === 'ae-template');
  assert.strictEqual(aeItem.status, 'ok');
  assert.ok(aeItem.detail.includes('高质量（带 Alpha）'));

  const permItem = diag.items.find((i) => i.id === 'permissions');
  assert.strictEqual(permItem.status, 'ok');

  if (diag.ffmpegInfo.found) {
    const ffItem = diag.items.find((i) => i.id === 'ffmpeg');
    const codecItem = diag.items.find((i) => i.id === 'codecs');
    assert.strictEqual(ffItem.status, 'ok');
    assert.strictEqual(codecItem.status, 'ok');
    assert.strictEqual(diag.readyToExport, true);
  }

  // 4. Test real gzipped binary decompression + chmod +x + probeBinary + atomic install
  if (process.platform !== 'win32') {
    const tmpWork = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-dep-test-'));
    try {
      const mockFfmpegScript =
        '#!/bin/sh\necho "ffmpeg version 6.1.1-static Copyright (c) 2000-2024"\necho "configuration: --enable-libx264 --enable-libx265"\n';
      const gzPath = path.join(tmpWork, 'mock-ffmpeg.gz');
      fs.writeFileSync(gzPath, zlib.gzipSync(Buffer.from(mockFfmpegScript, 'utf8')));

      const destDir = path.join(tmpWork, 'managed-bin');
      const stages = [];
      const res = await depManager.finalizeGzippedBinary(gzPath, destDir, 'ffmpeg', ({ stage }) => {
        stages.push(stage);
      });

      assert.strictEqual(res.ok, true);
      assert.strictEqual(res.version, '6.1.1-static');
      assert.strictEqual(res.hasLibx264, true);
      assert.strictEqual(res.hasLibx265, true);
      assert.ok(fs.existsSync(path.join(destDir, 'ffmpeg')));
      assert.ok(stages.includes('extracting'));
      assert.ok(stages.includes('verifying'));
      assert.ok(stages.includes('done'));
    } finally {
      fs.rmSync(tmpWork, { recursive: true, force: true });
    }
  }

  console.log('✅ test-dependency-manager.js: All diagnostics & gzip install assertions passed!');
}

main().catch((err) => {
  console.error('❌ test-dependency-manager.js failed:', err);
  process.exit(1);
});
