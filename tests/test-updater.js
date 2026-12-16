'use strict';

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const updater = require(path.join(__dirname, '..', 'plugin', 'client', 'js', 'updater.js'));

function createFakePlugin(dir, version, hostJsxContent, extraBinFile) {
  fs.mkdirSync(path.join(dir, 'CSXS'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'client'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'jsx'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'bin'), { recursive: true });

  fs.writeFileSync(
    path.join(dir, 'CSXS', 'manifest.xml'),
    `<ExtensionManifest ExtensionBundleVersion="${version}"></ExtensionManifest>`
  );
  fs.writeFileSync(path.join(dir, 'client', 'index.html'), `<html>v${version}</html>`);
  fs.writeFileSync(path.join(dir, 'jsx', 'host.jsx'), hostJsxContent || '// host v1');
  fs.writeFileSync(path.join(dir, 'bin', 'README.txt'), 'readme');

  if (extraBinFile) {
    const binSub = path.join(dir, 'bin', 'darwin-arm64');
    fs.mkdirSync(binSub, { recursive: true });
    fs.writeFileSync(path.join(binSub, 'ffmpeg'), extraBinFile);
  }
}

async function main() {
  // 1. SemVer comparison tests
  assert.strictEqual(updater.compareVersions('1.1.0', '1.0.1'), 1);
  assert.strictEqual(updater.compareVersions('v1.10.0', '1.2.9'), 1);
  assert.strictEqual(updater.compareVersions('v1.1.0', '1.1.0'), 0);
  assert.strictEqual(updater.compareVersions('1.0.0', '1.0.1'), -1);

  // 2. Mirror prefix builder & automatic domestic fallback candidates
  assert.strictEqual(
    updater.buildMirroredUrl('https://github.com/a/b.zip', ''),
    'https://github.com/a/b.zip'
  );
  assert.strictEqual(
    updater.buildMirroredUrl('https://github.com/a/b.zip', 'https://ghfast.top'),
    'https://ghfast.top/https://github.com/a/b.zip'
  );
  assert.strictEqual(
    updater.buildMirroredUrl('https://github.com/a/b.zip', 'https://ghfast.top/'),
    'https://ghfast.top/https://github.com/a/b.zip'
  );

  // Default GitHub URL builds: Direct -> Built-in Domestic Mirrors
  const ghCandidates = updater.buildDownloadCandidates('https://github.com/a/b.zip', '');
  assert.ok(ghCandidates.length >= 4, 'Should include direct + 3 built-in domestic mirrors');
  assert.strictEqual(ghCandidates[0].url, 'https://github.com/a/b.zip');
  assert.strictEqual(ghCandidates[0].isMirror, false);
  assert.strictEqual(ghCandidates[1].url, 'https://ghfast.top/https://github.com/a/b.zip');
  assert.strictEqual(ghCandidates[1].isMirror, true);

  // Custom mirror prefix goes first, then direct, then deduplicated built-in mirrors
  const customCandidates = updater.buildDownloadCandidates('https://github.com/a/b.zip', 'https://ghfast.top');
  assert.strictEqual(customCandidates[0].url, 'https://ghfast.top/https://github.com/a/b.zip');
  assert.strictEqual(customCandidates[1].url, 'https://github.com/a/b.zip');
  assert.strictEqual(
    customCandidates.filter((c) => c.url === 'https://ghfast.top/https://github.com/a/b.zip').length,
    1,
    'Mirror URLs must be deduplicated'
  );

  // Non-GitHub URLs (local/intranet) must NOT get GitHub proxy prefixes appended
  const localCandidates = updater.buildDownloadCandidates('http://127.0.0.1:8080/pkg.zip', '');
  assert.strictEqual(localCandidates.length, 1);
  assert.strictEqual(localCandidates[0].url, 'http://127.0.0.1:8080/pkg.zip');

  // Verify downloadWithMirrorFallback rolls over from failed direct -> domestic mirror 1
  {
    const fbTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-mirror-fb-'));
    try {
      const dest = path.join(fbTmp, 'file.gz');
      const triedUrls = [];
      const fbRes = await updater.downloadWithMirrorFallback('https://github.com/a/b.gz', dest, {
        mirrorPrefix: '',
        downloadFn: async (url, outPath) => {
          triedUrls.push(url);
          if (triedUrls.length === 1) {
            throw new Error('网络连接超时');
          }
          fs.writeFileSync(outPath, 'ok-from-mirror');
          return { destPath: outPath, size: 14 };
        }
      });
      assert.strictEqual(triedUrls.length, 2);
      assert.strictEqual(triedUrls[0], 'https://github.com/a/b.gz');
      assert.strictEqual(triedUrls[1], 'https://ghfast.top/https://github.com/a/b.gz');
      assert.strictEqual(fbRes.attempts, 2);
      assert.strictEqual(fbRes.candidate.isMirror, true);
      assert.strictEqual(fs.readFileSync(dest, 'utf8'), 'ok-from-mirror');
    } finally {
      fs.rmSync(fbTmp, { recursive: true, force: true });
    }
  }

  // 3. Cooldown check
  const now = 1_700_000_000_000;
  assert.strictEqual(updater.shouldAutoCheck(0, now), true);
  assert.strictEqual(updater.shouldAutoCheck(now - 1000, now), false);
  assert.strictEqual(updater.shouldAutoCheck(now - updater.CHECK_COOLDOWN_MS, now), true);

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-updater-test-'));
  let server = null;

  try {
    // 4. Dev-symlink guard test
    const realSrc = path.join(workDir, 'real-plugin');
    const symLink = path.join(workDir, 'symlink-plugin');
    createFakePlugin(realSrc, '1.0.1');
    fs.symlinkSync(realSrc, symLink);
    const symMode = updater.detectInstallMode(symLink);
    assert.strictEqual(symMode.mode, 'dev-symlink');

    // 5. Build a real v1.2.0 zip package + SHA256SUMS.txt
    const installedDir = path.join(workDir, 'installed-ext');
    createFakePlugin(installedDir, '1.0.1', '// host v1', 'USER_CUSTOM_FFMPEG_BINARY');
    assert.strictEqual(updater.getInstalledVersion(installedDir), '1.0.1');
    assert.strictEqual(updater.detectInstallMode(installedDir).mode, 'hot-replace');

    const pkgStage = path.join(workDir, 'pkg-stage');
    const newPluginSrc = path.join(pkgStage, 'AlphaMP4Exporter-1.2.0', 'plugin');
    createFakePlugin(newPluginSrc, '1.2.0', '// host v2 updated');

    const zipName = 'AlphaMP4Exporter-1.2.0.zip';
    const zipPath = path.join(workDir, zipName);
    execFileSync('/usr/bin/zip', ['-rq', zipPath, 'AlphaMP4Exporter-1.2.0'], { cwd: pkgStage });

    const realSha = await updater.computeFileSha256(zipPath);
    const validSums = `${realSha}  ${zipName}\n`;
    const tamperedSums = `${'0'.repeat(64)}  ${zipName}\n`;

    // Verify SHA256 pass & fail
    const okVerify = await updater.verifySha256(zipPath, validSums, zipName);
    assert.strictEqual(okVerify.verified, true);

    let rejectedTampered = false;
    try {
      await updater.verifySha256(zipPath, tamperedSums, zipName);
    } catch (e) {
      rejectedTampered = e.message.includes('SHA256 校验失败');
    }
    assert.strictEqual(rejectedTampered, true, 'Tampered SHA256 must throw');

    // 6. Test direct extraction, structure validation & applyHotReplaceUpdate (works fully offline/sandboxed)
    const directExtractDir = path.join(workDir, 'direct-extract');
    await updater.extractZipArchive(zipPath, directExtractDir);
    const locatedPluginRoot = updater.findPluginRootInExtracted(directExtractDir);
    assert.strictEqual(updater.getInstalledVersion(locatedPluginRoot), '1.2.0');

    const directSwap = updater.applyHotReplaceUpdate(locatedPluginRoot, installedDir);
    assert.strictEqual(directSwap.ok, true);
    assert.strictEqual(directSwap.requiresAERestart, true);
    assert.strictEqual(directSwap.preservedBin, true);
    assert.strictEqual(updater.getInstalledVersion(installedDir), '1.2.0');
    assert.strictEqual(fs.readFileSync(path.join(installedDir, 'client', 'index.html'), 'utf8'), '<html>v1.2.0</html>');
    assert.strictEqual(
      fs.readFileSync(path.join(installedDir, 'bin', 'darwin-arm64', 'ffmpeg'), 'utf8'),
      'USER_CUSTOM_FFMPEG_BINARY'
    );

    // 7. Full E2E checkForUpdates + performUpdate against local HTTP server (with 302 redirect!)
    const installedDirHttp = path.join(workDir, 'installed-ext-http');
    createFakePlugin(installedDirHttp, '1.0.1', '// host v1', 'USER_CUSTOM_FFMPEG_HTTP');
    const zipBuffer = fs.readFileSync(zipPath);
    server = http.createServer((req, res) => {
      const base = `http://127.0.0.1:${server.address().port}`;
      if (req.url === '/releases/latest') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            tag_name: 'v1.2.0',
            name: 'v1.2.0 Test Release',
            body: '新增自动更新测试版本',
            html_url: `${base}/release-page`,
            assets: [
              { name: zipName, browser_download_url: `${base}/download-redirect/${zipName}`, size: zipBuffer.length },
              { name: 'SHA256SUMS.txt', browser_download_url: `${base}/assets/SHA256SUMS.txt`, size: validSums.length }
            ]
          })
        );
        return;
      }
      if (req.url === `/download-redirect/${zipName}`) {
        res.writeHead(302, { Location: `/assets/${zipName}` });
        res.end();
        return;
      }
      if (req.url === `/assets/${zipName}`) {
        res.writeHead(200, {
          'Content-Type': 'application/zip',
          'Content-Length': String(zipBuffer.length)
        });
        res.end(zipBuffer);
        return;
      }
      if (req.url === '/assets/SHA256SUMS.txt') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end(validSums);
        return;
      }
      res.writeHead(404);
      res.end('Not Found');
    });

    try {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
      });
      const port = server.address().port;

      const info = await updater.checkForUpdates({
        extensionRoot: installedDirHttp,
        apiUrl: `http://127.0.0.1:${port}/releases/latest`
      });
      assert.strictEqual(info.hasUpdate, true);
      assert.strictEqual(info.latestVersion, '1.2.0');
      assert.strictEqual(info.installMode.mode, 'hot-replace');

      const stagesSeen = [];
      const updateRes = await updater.performUpdate({
        updateInfo: info,
        extensionRoot: installedDirHttp,
        mirrorPrefix: '',
        onStatus: ({ stage }) => stagesSeen.push(stage)
      });

      assert.strictEqual(updateRes.ok, true);
      assert.strictEqual(updateRes.mode, 'hot-replace');
      assert.strictEqual(updateRes.requiresAERestart, true);
      assert.strictEqual(updateRes.preservedBin, true);
      assert.ok(stagesSeen.includes('downloading'));
      assert.ok(stagesSeen.includes('verifying'));
      assert.ok(stagesSeen.includes('installing'));
      assert.ok(stagesSeen.includes('done'));
      assert.strictEqual(updater.getInstalledVersion(installedDirHttp), '1.2.0');
      assert.strictEqual(
        fs.readFileSync(path.join(installedDirHttp, 'bin', 'darwin-arm64', 'ffmpeg'), 'utf8'),
        'USER_CUSTOM_FFMPEG_HTTP'
      );
      console.log('✅ test-updater.js: All unit, hot-replace & HTTP E2E update assertions passed!');
    } catch (netErr) {
      if (netErr && (netErr.code === 'EPERM' || netErr.code === 'EACCES')) {
        console.log('✅ test-updater.js: All unit, SHA256, unzip & hot-replace assertions passed (HTTP loopback skipped in sandbox).');
      } else {
        throw netErr;
      }
    }
  } finally {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('❌ test-updater.js failed:', err);
  process.exit(1);
});
