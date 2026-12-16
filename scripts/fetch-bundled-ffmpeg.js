#!/usr/bin/env node
'use strict';

/**
 * Download & cache static FFmpeg binaries for installer bundling.
 * Reuses plugin/client/presets/dependencies.json and updater.js mirror fallback.
 *
 * Usage:
 *   node scripts/fetch-bundled-ffmpeg.js [target1 target2 ...]
 *   Defaults to: darwin-arm64 darwin-x64 win32-x64
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const REPO_ROOT = path.resolve(__dirname, '..');
const CLIENT_DIR = path.join(REPO_ROOT, 'plugin', 'client');
const CACHE_DIR = path.join(REPO_ROOT, '.cache', 'ffmpeg-static');

const depManager = require(path.join(CLIENT_DIR, 'js', 'dependency-manager.js'));
const updater = require(path.join(CLIENT_DIR, 'js', 'updater.js'));
const ffmpegLocator = require(path.join(CLIENT_DIR, 'js', 'ffmpeg-locator.js'));

function gunzipFile(srcGz, dstBin) {
  return new Promise((resolve, reject) => {
    const inp = fs.createReadStream(srcGz);
    const gz = zlib.createGunzip();
    const out = fs.createWriteStream(dstBin);
    const fail = (err) => {
      try { inp.destroy(); } catch (e) {}
      try { gz.destroy(); } catch (e) {}
      try { out.destroy(); } catch (e) {}
      reject(err);
    };
    inp.on('error', fail);
    gz.on('error', fail);
    out.on('error', fail);
    out.on('finish', resolve);
    inp.pipe(gz).pipe(out);
  });
}

async function fetchTarget(config, platformKey) {
  const target = config.ffmpeg && config.ffmpeg.targets && config.ffmpeg.targets[platformKey];
  if (!target || !target.url) {
    throw new Error(`dependencies.json 缺少平台配置: ${platformKey}`);
  }

  const targetDir = path.join(CACHE_DIR, platformKey);
  fs.mkdirSync(targetDir, { recursive: true });
  const finalBin = path.join(targetDir, target.binaryName);

  // Reuse cached binary if already present and non-trivial (> 5 MB)
  if (fs.existsSync(finalBin) && fs.statSync(finalBin).size > 5 * 1024 * 1024) {
    const sizeMB = (fs.statSync(finalBin).size / (1024 * 1024)).toFixed(1);
    console.log(`✅ [缓存命中] ${platformKey}/${target.binaryName} (${sizeMB} MB)`);
    return finalBin;
  }

  const gzTmp = path.join(targetDir, `.download-${Date.now()}.gz`);
  const binTmp = path.join(targetDir, `.extract-${Date.now()}`);
  const urlsToTry = [target.url];
  if (target.fallbackUrl) urlsToTry.push(target.fallbackUrl);
  const fallbackMirrors = Array.isArray(config.defaultMirrors) ? config.defaultMirrors : updater.DEFAULT_MIRROR_PREFIXES;
  const userMirror = process.env.MIRROR_PREFIX || '';

  try {
    let ok = false;
    let lastErr = null;
    for (let i = 0; i < urlsToTry.length; i++) {
      try {
        await updater.downloadWithMirrorFallback(urlsToTry[i], gzTmp, {
          mirrorPrefix: userMirror,
          fallbackMirrors,
          directTimeoutMs: 12000,
          mirrorTimeoutMs: 90000,
          onAttempt: ({ candidate }) => {
            console.log(`==> [${platformKey}] 下载中: ${candidate.label}...`);
          }
        });
        ok = true;
        break;
      } catch (e) {
        lastErr = e;
      }
    }
    if (!ok) {
      throw new Error(`下载 ${platformKey} FFmpeg 失败: ${lastErr ? lastErr.message : '未知错误'}`);
    }

    console.log(`==> [${platformKey}] 解压静态二进制...`);
    await gunzipFile(gzTmp, binTmp);
    if (!target.binaryName.endsWith('.exe')) {
      fs.chmodSync(binTmp, 0o755);
    }
    fs.renameSync(binTmp, finalBin);

    const sizeMB = (fs.statSync(finalBin).size / (1024 * 1024)).toFixed(1);
    console.log(`✅ [${platformKey}] 已就绪: ${finalBin} (${sizeMB} MB)`);
    return finalBin;
  } finally {
    try { if (fs.existsSync(gzTmp)) fs.unlinkSync(gzTmp); } catch (e) {}
    try { if (fs.existsSync(binTmp)) fs.unlinkSync(binTmp); } catch (e) {}
  }
}

async function main() {
  const args = process.argv.slice(2);
  const targets = args.length > 0 ? args : ['darwin-arm64', 'darwin-x64', 'win32-x64'];
  const config = depManager.loadDependencyConfig(CLIENT_DIR);

  for (const key of targets) {
    const binPath = await fetchTarget(config, key);
    // If this matches the current host platform, probe its codecs immediately!
    if (key === `${process.platform}-${process.arch}`) {
      const probe = await ffmpegLocator.probeBinary(binPath, 8000);
      if (!probe.ok) {
        throw new Error(`本机架构 ${key} FFmpeg 校验失败: ${probe.error}`);
      }
      console.log(
        `🔎 [${key}] 编码器校验: v${probe.version} | libx264=${probe.hasLibx264} | libx265=${probe.hasLibx265} | libwebp=${probe.hasLibwebp}`
      );
    }
  }
}

main().catch((err) => {
  console.error('❌ fetch-bundled-ffmpeg.js failed:', err.message || err);
  process.exit(1);
});
