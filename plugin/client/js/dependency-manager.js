'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { execFile } = require('child_process');

const ffmpegLocator = require('./ffmpeg-locator');
const updater = require('./updater');

function loadDependencyConfig(clientDir) {
  const cfgPath = path.join(clientDir, 'presets', 'dependencies.json');
  return JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
}

function getPlatformKey() {
  return `${process.platform}-${process.arch}`;
}

function getSourceLabel(source) {
  switch (source) {
    case 'bundled': return '内置';
    case 'managed': return '一键安装';
    case 'custom': return '手动指定';
    case 'system': return '本机';
    default: return '未安装';
  }
}

function checkWritableDir(dirPath) {
  try {
    fs.mkdirSync(dirPath, { recursive: true });
    const probe = path.join(dirPath, `.perm_probe_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`);
    fs.writeFileSync(probe, 'ok');
    fs.unlinkSync(probe);
    return { writable: true, path: dirPath };
  } catch (err) {
    return { writable: false, path: dirPath, error: err.message };
  }
}

function decompressGzipFile(gzPath, outPath) {
  return new Promise((resolve, reject) => {
    const src = fs.createReadStream(gzPath);
    const gunzip = zlib.createGunzip();
    const dst = fs.createWriteStream(outPath);

    const fail = (err) => {
      try { src.destroy(); } catch (e) {}
      try { gunzip.destroy(); } catch (e) {}
      try { dst.destroy(); } catch (e) {}
      reject(new Error(`解压 FFmpeg 失败: ${err.message}`));
    };

    src.on('error', fail);
    gunzip.on('error', fail);
    dst.on('error', fail);
    dst.on('finish', () => resolve(outPath));

    src.pipe(gunzip).pipe(dst);
  });
}

function clearMacQuarantine(filePath) {
  if (process.platform !== 'darwin') return Promise.resolve();
  return new Promise((resolve) => {
    try {
      const child = execFile('xattr', ['-d', 'com.apple.quarantine', filePath], () => {
        // Ignore error when quarantine attribute does not exist or xattr is restricted
        resolve();
      });
      if (child && typeof child.on === 'function') {
        child.on('error', () => resolve());
      }
    } catch (e) {
      resolve();
    }
  });
}

/**
 * Full 4-item environment diagnostics:
 * 1. FFmpeg executable & version
 * 2. Video codecs (libx264 / libx265)
 * 3. AE Alpha Output Module template
 * 4. Temp directory, managed bin directory & plugin update permissions
 */
async function runFullDiagnostics(options) {
  const opts = options || {};
  const ffmpegInfo = await ffmpegLocator.locateFFmpeg({
    extensionRoot: opts.extensionRoot,
    customPath: opts.customFfmpegPath
  });

  // 1. FFmpeg check
  const ffmpegItem = ffmpegInfo.found
    ? {
        id: 'ffmpeg',
        title: 'FFmpeg 核心转码引擎',
        status: 'ok',
        badge: `v${ffmpegInfo.version} (${getSourceLabel(ffmpegInfo.source)})`,
        detail: ffmpegInfo.path
      }
    : {
        id: 'ffmpeg',
        title: 'FFmpeg 核心转码引擎',
        status: 'error',
        badge: '未安装',
        detail: '未检测到可用的 FFmpeg，请点击下方「一键安装 FFmpeg」自动部署（免 Homebrew / 免密码）。'
      };

  // 2. Codecs check (H.264 / H.265 / WebP)
  let codecItem;
  const webpReady = Boolean(ffmpegInfo.hasLibwebp || ffmpegInfo.hasImg2webp);
  const webpEngineLabel = ffmpegInfo.hasLibwebp
    ? 'FFmpeg (libwebp)'
    : (ffmpegInfo.hasImg2webp ? 'img2webp 降级兼容' : '缺失');

  if (!ffmpegInfo.found) {
    codecItem = {
      id: 'codecs',
      title: '视频与动图编码器 (H.264 / H.265 / WebP)',
      status: 'error',
      badge: '等待 FFmpeg',
      detail: '需先安装 FFmpeg 后方可检测 libx264 / libx265 / libwebp 编码器支持。'
    };
  } else if (ffmpegInfo.hasLibx264 && ffmpegInfo.hasLibx265 && webpReady) {
    codecItem = {
      id: 'codecs',
      title: '视频与动图编码器 (H.264 / H.265 / WebP)',
      status: 'ok',
      badge: 'x264 + x265 + WebP',
      detail: `已支持 libx264、libx265 及 WebP 透明动图（当前 WebP 引擎：${webpEngineLabel}）。`
    };
  } else if (ffmpegInfo.hasLibx264) {
    const missing = [];
    if (!ffmpegInfo.hasLibx265) missing.push('libx265 (KRN H.265)');
    if (!webpReady) missing.push('libwebp / img2webp (WebP 导出)');
    codecItem = {
      id: 'codecs',
      title: '视频与动图编码器 (H.264 / H.265 / WebP)',
      status: 'warn',
      badge: webpReady ? '缺 H.265' : '缺 WebP 编码器',
      detail: `已支持 libx264，缺少 ${missing.join('、')}；点击「一键安装 FFmpeg」可部署完整静态版（macOS 也可执行 brew install webp）。`
    };
  } else {
    codecItem = {
      id: 'codecs',
      title: '视频与动图编码器 (H.264 / H.265 / WebP)',
      status: 'error',
      badge: '缺少 libx264',
      detail: '当前 FFmpeg 未编译 libx264 编码器，建议点击「一键安装 FFmpeg」替换为完整静态版。'
    };
  }

  // 3. AE Alpha Output Module template check
  let aeEnv = null;
  if (typeof opts.checkAEEnvironment === 'function') {
    try {
      aeEnv = await opts.checkAEEnvironment();
    } catch (e) {
      aeEnv = { ok: false, error: e.message };
    }
  }

  let aeItem;
  if (!aeEnv) {
    aeItem = {
      id: 'ae-template',
      title: 'AE 带 Alpha 输出模块模板',
      status: 'info',
      badge: '未在 AE 内运行',
      detail: '在 After Effects 中打开插件面板后将自动检测内置带 Alpha 输出模板。'
    };
  } else if (!aeEnv.ok) {
    aeItem = {
      id: 'ae-template',
      title: 'AE 带 Alpha 输出模块模板',
      status: 'warn',
      badge: '检测受限',
      detail: aeEnv.error || '无法读取 AE 输出模块模板。'
    };
  } else if (aeEnv.status === 'no-project' || aeEnv.status === 'no-comp') {
    aeItem = {
      id: 'ae-template',
      title: 'AE 带 Alpha 输出模块模板',
      status: 'info',
      badge: `AE ${aeEnv.appVersion || ''}`.trim(),
      detail: '请先在 AE 中新建或打开任意合成，再点击「重新体检」以校验带 Alpha 模板。'
    };
  } else if (aeEnv.hasAlphaTemplate) {
    aeItem = {
      id: 'ae-template',
      title: 'AE 带 Alpha 输出模块模板',
      status: 'ok',
      badge: '已验证',
      detail: `已试用模板「${aeEnv.matchedTemplate}」(AE ${aeEnv.appVersion || ''}, 共 ${aeEnv.templateCount} 个模板)。`
    };
  } else {
    aeItem = {
      id: 'ae-template',
      title: 'AE 带 Alpha 输出模块模板',
      status: 'warn',
      badge: '未匹配到 Alpha 模板',
      detail: (aeEnv.templateFailures && aeEnv.templateFailures.length
        ? `已尝试：${aeEnv.templateFailures.join('；')}。\n` : '') +
        '请在 AE「编辑 → 模板 → 输出模块」中加载或创建模板，通道设为 RGB + Alpha。'
    };
  }

  // 4. Write permissions & managed directory check
  const tempCheck = checkWritableDir(os.tmpdir());
  const managedDir = opts.managedBinDir || ffmpegLocator.getManagedBinDir();
  const managedDirCheck = checkWritableDir(managedDir);
  const installMode = updater.detectInstallMode(opts.extensionRoot);

  let permItem;
  if (tempCheck.writable && managedDirCheck.writable) {
    permItem = {
      id: 'permissions',
      title: '缓存目录与安装权限',
      status: 'ok',
      badge: '全部可写',
      detail: `临时目录与依赖目录可写（${managedDirCheck.path}）；插件更新模式：${installMode.label}。`
    };
  } else {
    permItem = {
      id: 'permissions',
      title: '缓存目录与安装权限',
      status: 'error',
      badge: '权限不足',
      detail: `目录不可写：${!tempCheck.writable ? tempCheck.path : managedDirCheck.path}`
    };
  }

  const items = [ffmpegItem, codecItem, aeItem, permItem];
  const needsFfmpegInstall = !ffmpegInfo.found || !ffmpegInfo.hasLibx264;
  const readyToExport = ffmpegInfo.found && ffmpegInfo.hasLibx264 && tempCheck.writable;

  return {
    items,
    ffmpegInfo,
    needsFfmpegInstall,
    readyToExport,
    platformKey: getPlatformKey(),
    managedFfmpegPath: ffmpegLocator.getManagedFfmpegPath()
  };
}

/**
 * Install from a local .gz file into the managed bin directory (used internally & for offline tests).
 */
async function finalizeGzippedBinary(gzPath, destDir, binaryName, onProgress) {
  const emit = (stage, percent, detail) => {
    if (typeof onProgress === 'function') onProgress({ stage, percent, detail });
  };

  fs.mkdirSync(destDir, { recursive: true });
  const tmpBin = path.join(destDir, `.${binaryName}.installing_${Date.now()}`);
  const finalBin = path.join(destDir, binaryName);

  try {
    emit('extracting', 85, '正在解压 FFmpeg 静态二进制...');
    await decompressGzipFile(gzPath, tmpBin);

    if (process.platform !== 'win32') {
      fs.chmodSync(tmpBin, 0o755);
    }
    await clearMacQuarantine(tmpBin);

    emit('verifying', 93, '正在校验 FFmpeg 可执行性与编码器支持...');
    const probe = await ffmpegLocator.probeBinary(tmpBin, 8000);
    if (!probe.ok) {
      throw new Error(`下载的 FFmpeg 无法正常运行: ${probe.error || '未知错误'}`);
    }

    // Atomic replacement (on Windows, unlink existing first if present)
    if (fs.existsSync(finalBin)) {
      try {
        fs.unlinkSync(finalBin);
      } catch (e) {}
    }
    fs.renameSync(tmpBin, finalBin);

    emit('done', 100, `FFmpeg v${probe.version} 安装成功并已自动激活！`);
    return {
      ok: true,
      path: finalBin,
      version: probe.version,
      hasLibx264: probe.hasLibx264,
      hasLibx265: probe.hasLibx265,
      hasLibwebp: probe.hasLibwebp
    };
  } finally {
    try {
      if (fs.existsSync(tmpBin)) fs.unlinkSync(tmpBin);
    } catch (e) {}
  }
}

/**
 * One-click download & install static FFmpeg into the user's Application Support / AppData directory.
 */
async function installManagedFFmpeg(options) {
  const opts = options || {};
  const emit = (stage, percent, detail) => {
    if (typeof opts.onProgress === 'function') opts.onProgress({ stage, percent, detail });
  };

  const config = loadDependencyConfig(opts.clientDir);
  const platformKey = opts.platformKey || getPlatformKey();
  const target = config.ffmpeg && config.ffmpeg.targets && config.ffmpeg.targets[platformKey];
  if (!target || !target.url) {
    throw new Error(`暂不支持当前平台架构 (${platformKey}) 的一键安装，请手动安装 FFmpeg 并在高级设置指定路径。`);
  }

  const destDir = opts.destDir || ffmpegLocator.getManagedBinDir();
  fs.mkdirSync(destDir, { recursive: true });

  const gzTempPath = path.join(destDir, `.ffmpeg-download-${Date.now()}.gz`);
  const urlsToTry = [target.url];
  if (target.fallbackUrl) urlsToTry.push(target.fallbackUrl);

  try {
    let downloaded = false;
    let lastErr = null;

    const fallbackMirrors = Array.isArray(config.defaultMirrors) && config.defaultMirrors.length > 0
      ? config.defaultMirrors
      : updater.DEFAULT_MIRROR_PREFIXES;

    for (let i = 0; i < urlsToTry.length; i++) {
      if (opts.cancelToken && opts.cancelToken.cancelled) {
        throw new Error('INSTALL_CANCELLED');
      }
      const rawUrl = urlsToTry[i];
      const versionTag = i === 0 ? '主版本' : '备用版本';

      try {
        await updater.downloadWithMirrorFallback(rawUrl, gzTempPath, {
          mirrorPrefix: opts.mirrorPrefix,
          fallbackMirrors,
          directTimeoutMs: 10000,
          mirrorTimeoutMs: 45000,
          cancelToken: opts.cancelToken,
          onAttempt: ({ index, candidate, previousError }) => {
            if (index === 0) {
              emit('downloading', 3, `正在连接 ${candidate.label} (${platformKey} · ${versionTag})...`);
            } else {
              const reason = previousError ? `（${previousError}）` : '';
              emit('downloading', 3, `上个源不可用${reason}，自动切换 ${candidate.label}...`);
            }
          },
          onProgress: ({ downloadedBytes, totalBytes, percent, candidate }) => {
            const mbDone = (downloadedBytes / (1024 * 1024)).toFixed(1);
            const mbTotal = totalBytes > 0 ? ` / ${(totalBytes / (1024 * 1024)).toFixed(1)} MB` : ' MB';
            const mappedPct = Math.max(4, Math.min(82, Math.round(percent * 0.82)));
            const srcTag = candidate && candidate.isMirror ? ` [${candidate.label}]` : '';
            emit('downloading', mappedPct, `正在下载 FFmpeg${srcTag} (${mbDone}${mbTotal})...`);
          }
        });
        downloaded = true;
        break;
      } catch (dlErr) {
        if (dlErr && (dlErr.message === 'UPDATE_CANCELLED' || dlErr.message === 'INSTALL_CANCELLED')) {
          throw new Error('INSTALL_CANCELLED');
        }
        lastErr = dlErr;
      }
    }

    if (!downloaded) {
      throw new Error(`下载 FFmpeg 失败：${lastErr ? lastErr.message : '网络错误'}`);
    }

    return await finalizeGzippedBinary(gzTempPath, destDir, target.binaryName, opts.onProgress);
  } finally {
    try {
      if (fs.existsSync(gzTempPath)) fs.unlinkSync(gzTempPath);
    } catch (e) {}
  }
}

module.exports = {
  loadDependencyConfig,
  getPlatformKey,
  getSourceLabel,
  checkWritableDir,
  decompressGzipFile,
  clearMacQuarantine,
  runFullDiagnostics,
  finalizeGzippedBinary,
  installManagedFFmpeg
};
