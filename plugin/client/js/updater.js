'use strict';

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const https = require('https');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

const DEFAULT_REPO = 'z83462971/ae-alpha-mp4-exporter';
const CHECK_COOLDOWN_MS = 24 * 60 * 60 * 1000; // 24 hours

function parseVersion(versionStr) {
  const cleaned = String(versionStr || '0.0.0')
    .trim()
    .replace(/^v/i, '')
    .split('-')[0];
  const parts = cleaned.split('.').map((n) => parseInt(n, 10) || 0);
  while (parts.length < 3) parts.push(0);
  return parts.slice(0, 3);
}

/**
 * Returns 1 if a > b, -1 if a < b, 0 if equal.
 */
function compareVersions(a, b) {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  for (let i = 0; i < 3; i++) {
    if (pa[i] > pb[i]) return 1;
    if (pa[i] < pb[i]) return -1;
  }
  return 0;
}

function getInstalledVersion(extensionRoot) {
  try {
    const manifestPath = path.join(extensionRoot, 'CSXS', 'manifest.xml');
    const xml = fs.readFileSync(manifestPath, 'utf8');
    const m = xml.match(/ExtensionBundleVersion="([^"]+)"/);
    if (m && m[1]) return m[1].trim();
  } catch (e) {}
  return '1.1.0';
}

function detectInstallMode(extensionRoot) {
  if (!extensionRoot || !fs.existsSync(extensionRoot)) {
    return { mode: 'unknown', writable: false, label: '未知路径' };
  }

  // Guard 1: Protect developer symlinked repo or direct git working tree
  try {
    const lstat = fs.lstatSync(extensionRoot);
    if (lstat.isSymbolicLink()) {
      return { mode: 'dev-symlink', writable: false, label: '开发软链模式' };
    }
    if (fs.existsSync(path.join(path.dirname(extensionRoot), '.git'))) {
      return { mode: 'dev-symlink', writable: false, label: '源码开发目录' };
    }
  } catch (e) {}

  // Guard 2: Probe real write permission
  const probePath = path.join(extensionRoot, `.update_probe_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`);
  try {
    fs.writeFileSync(probePath, 'ok');
    fs.unlinkSync(probePath);
    return { mode: 'hot-replace', writable: true, label: '支持原地热更新' };
  } catch (e) {
    if (process.platform === 'darwin') {
      return { mode: 'pkg-installer', writable: false, label: '系统目录（唤起 .pkg 安装向导）' };
    }
    return { mode: 'manual', writable: false, label: '只读目录（需手动更新）' };
  }
}

function buildMirroredUrl(rawUrl, mirrorPrefix) {
  const prefix = String(mirrorPrefix || '').trim();
  if (!prefix) return rawUrl;
  const normalizedPrefix = prefix.endsWith('/') ? prefix : `${prefix}/`;
  return normalizedPrefix + rawUrl;
}

function shouldAutoCheck(lastCheckAt, nowMs) {
  const now = nowMs != null ? nowMs : Date.now();
  const last = Number(lastCheckAt) || 0;
  return now - last >= CHECK_COOLDOWN_MS;
}

function httpRequestStream(urlStr, options, redirectDepth) {
  const depth = redirectDepth || 0;
  if (depth > 8) {
    return Promise.reject(new Error('HTTP 重定向次数过多'));
  }

  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(urlStr);
    } catch (e) {
      reject(new Error(`无效的 URL: ${urlStr}`));
      return;
    }

    const client = parsed.protocol === 'http:' ? http : https;
    const req = client.get(
      parsed,
      {
        headers: Object.assign(
          {
            'User-Agent': `AE-Alpha-MP4-Exporter/${(options && options.currentVersion) || '1.1.0'}`,
            Accept: (options && options.accept) || '*/*'
          },
          (options && options.headers) || {}
        ),
        timeout: (options && options.timeoutMs) || 12000
      },
      (res) => {
        const code = res.statusCode || 0;
        if ([301, 302, 303, 307, 308].includes(code) && res.headers.location) {
          res.resume();
          const nextUrl = new URL(res.headers.location, parsed).toString();
          httpRequestStream(nextUrl, options, depth + 1).then(resolve, reject);
          return;
        }
        if (code < 200 || code >= 300) {
          let errBody = '';
          res.on('data', (c) => {
            if (errBody.length < 512) errBody += c.toString('utf8');
          });
          res.on('end', () => {
            reject(new Error(`请求失败 (HTTP ${code})${errBody ? ': ' + errBody.slice(0, 120) : ''}`));
          });
          return;
        }
        resolve({ res, req });
      }
    );

    req.on('timeout', () => {
      req.destroy(new Error('网络连接超时'));
    });

    req.on('error', (err) => {
      reject(err);
    });
  });
}

async function httpGetText(urlStr, options) {
  const { res } = await httpRequestStream(urlStr, options);
  return new Promise((resolve, reject) => {
    const chunks = [];
    res.on('data', (c) => chunks.push(c));
    res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    res.on('error', reject);
  });
}

async function downloadFileWithProgress(urlStr, destPath, options) {
  const opts = options || {};
  const { res, req } = await httpRequestStream(urlStr, {
    currentVersion: opts.currentVersion,
    timeoutMs: opts.timeoutMs || 30000
  });

  const totalBytes = parseInt(res.headers['content-length'] || '0', 10) || 0;
  let downloadedBytes = 0;

  return new Promise((resolve, reject) => {
    const out = fs.createWriteStream(destPath);
    let cancelled = false;

    const onCancel = () => {
      cancelled = true;
      try { req.destroy(); } catch (e) {}
      try { out.destroy(); } catch (e) {}
      try { if (fs.existsSync(destPath)) fs.unlinkSync(destPath); } catch (e) {}
      reject(new Error('UPDATE_CANCELLED'));
    };

    if (opts.cancelToken) {
      if (opts.cancelToken.cancelled) {
        onCancel();
        return;
      }
      opts.cancelToken.listeners.push(onCancel);
    }

    res.on('data', (chunk) => {
      if (cancelled) return;
      downloadedBytes += chunk.length;
      if (typeof opts.onProgress === 'function') {
        const percent = totalBytes > 0 ? Math.min(99, Math.round((downloadedBytes / totalBytes) * 100)) : 0;
        opts.onProgress({ downloadedBytes, totalBytes, percent });
      }
    });

    res.on('error', (err) => {
      if (cancelled) return;
      out.destroy();
      reject(err);
    });

    out.on('error', (err) => {
      if (cancelled) return;
      reject(err);
    });

    out.on('finish', () => {
      if (cancelled) return;
      if (typeof opts.onProgress === 'function') {
        opts.onProgress({ downloadedBytes, totalBytes: totalBytes || downloadedBytes, percent: 100 });
      }
      resolve({ destPath, size: downloadedBytes });
    });

    res.pipe(out);
  });
}

function computeFileSha256(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (d) => hash.update(d));
    stream.on('end', () => resolve(hash.digest('hex').toLowerCase()));
    stream.on('error', reject);
  });
}

function parseChecksumsText(text) {
  const map = {};
  const lines = String(text || '').split(/\r?\n/);
  for (const line of lines) {
    const m = line.trim().match(/^([a-fA-F0-9]{64})\s+\*?(.+)$/);
    if (m) {
      const fileName = path.basename(m[2].trim());
      map[fileName] = m[1].toLowerCase();
    }
  }
  return map;
}

async function verifySha256(filePath, checksumsText, assetFileName) {
  const map = parseChecksumsText(checksumsText);
  const expected = map[path.basename(assetFileName)];
  if (!expected) {
    return { verified: false, skipped: true };
  }
  const actual = await computeFileSha256(filePath);
  if (actual !== expected) {
    throw new Error(`安装包 SHA256 校验失败（期望 ${expected.slice(0, 12)}...，实际 ${actual.slice(0, 12)}...），已中止更新。`);
  }
  return { verified: true, sha256: actual };
}

function pickReleaseAssets(releaseAssets) {
  const list = Array.isArray(releaseAssets) ? releaseAssets : [];
  const findBy = (re) => {
    const found = list.find((a) => a && typeof a.name === 'string' && re.test(a.name));
    return found ? { name: found.name, url: found.browser_download_url, size: found.size || 0 } : null;
  };
  return {
    pkg: findBy(/\.pkg$/i),
    zip: findBy(/\.zip$/i),
    checksums: findBy(/SHA256SUMS(\.txt)?$/i)
  };
}

async function checkForUpdates(options) {
  const opts = options || {};
  const repo = opts.repo || DEFAULT_REPO;
  const currentVersion = opts.currentVersion || getInstalledVersion(opts.extensionRoot);
  const installMode = opts.installMode || detectInstallMode(opts.extensionRoot);
  const apiUrl = opts.apiUrl || `https://api.github.com/repos/${repo}/releases/latest`;

  const rawText = await httpGetText(apiUrl, {
    currentVersion,
    accept: 'application/vnd.github+json',
    timeoutMs: opts.timeoutMs || 10000
  });

  const data = JSON.parse(rawText);
  const latestTag = String(data.tag_name || data.name || '').trim();
  const latestVersion = latestTag.replace(/^v/i, '');
  const hasUpdate = latestVersion ? compareVersions(latestVersion, currentVersion) > 0 : false;

  return {
    hasUpdate,
    currentVersion,
    latestVersion,
    latestTag,
    releaseName: data.name || latestTag,
    releaseNotes: data.body || '暂无更新说明。',
    htmlUrl: data.html_url || `https://github.com/${repo}/releases/latest`,
    publishedAt: data.published_at || '',
    assets: pickReleaseAssets(data.assets),
    installMode
  };
}

function extractZipArchive(zipPath, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  return new Promise((resolve, reject) => {
    if (process.platform === 'win32') {
      execFile(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `Expand-Archive -LiteralPath '${zipPath.replace(/'/g, "''")}' -DestinationPath '${destDir.replace(/'/g, "''")}' -Force`
        ],
        { windowsHide: true, timeout: 60000 },
        (err, _stdout, stderr) => {
          if (err) reject(new Error(`解压更新包失败: ${stderr || err.message}`));
          else resolve(destDir);
        }
      );
      return;
    }

    execFile(
      '/usr/bin/unzip',
      ['-oq', zipPath, '-d', destDir],
      { timeout: 60000 },
      (err, _stdout, stderr) => {
        if (err) reject(new Error(`解压更新包失败: ${stderr || err.message}`));
        else resolve(destDir);
      }
    );
  });
}

function isValidPluginRoot(dir) {
  return (
    fs.existsSync(path.join(dir, 'CSXS', 'manifest.xml')) &&
    fs.existsSync(path.join(dir, 'client', 'index.html')) &&
    fs.existsSync(path.join(dir, 'jsx', 'host.jsx'))
  );
}

function findPluginRootInExtracted(extractDir) {
  if (isValidPluginRoot(extractDir)) return extractDir;

  const directPlugin = path.join(extractDir, 'plugin');
  if (isValidPluginRoot(directPlugin)) return directPlugin;

  const entries = fs.readdirSync(extractDir, { withFileTypes: true });
  for (const ent of entries) {
    if (!ent.isDirectory() || ent.name === '__MACOSX') continue;
    const sub = path.join(extractDir, ent.name);
    if (isValidPluginRoot(sub)) return sub;
    const subPlugin = path.join(sub, 'plugin');
    if (isValidPluginRoot(subPlugin)) return subPlugin;
  }

  throw new Error('更新包结构校验失败：缺少 CSXS/manifest.xml、client/index.html 或 jsx/host.jsx');
}

function copyDirRecursive(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  const entries = fs.readdirSync(src, { withFileTypes: true });
  for (const ent of entries) {
    if (ent.name === '.DS_Store') continue;
    const srcPath = path.join(src, ent.name);
    const dstPath = path.join(dst, ent.name);
    if (ent.isDirectory()) {
      copyDirRecursive(srcPath, dstPath);
    } else if (ent.isFile()) {
      fs.copyFileSync(srcPath, dstPath);
    }
  }
}

function clearDirContents(dirPath) {
  if (!fs.existsSync(dirPath)) return;
  for (const name of fs.readdirSync(dirPath)) {
    fs.rmSync(path.join(dirPath, name), { recursive: true, force: true });
  }
}

function filesDiffer(pathA, pathB) {
  try {
    const a = fs.readFileSync(pathA);
    const b = fs.readFileSync(pathB);
    return !a.equals(b);
  } catch (e) {
    return true;
  }
}

/**
 * Hot-replace plugin files inside a user-writable extension directory.
 * - Creates a full backup before replacing and rolls back automatically on failure.
 * - Preserves any user-placed FFmpeg binaries in `bin/`.
 * - Detects whether host.jsx or manifest.xml changed to advise AE restart.
 */
function applyHotReplaceUpdate(extractedPluginDir, extensionRoot) {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-alpha-mp4-swap-'));
  const backupDir = path.join(workDir, 'backup');
  const binStashDir = path.join(workDir, 'bin-stash');

  try {
    // Detect if host-side files changed (requires AE restart vs instant panel reload)
    const requiresAERestart =
      filesDiffer(path.join(extensionRoot, 'jsx', 'host.jsx'), path.join(extractedPluginDir, 'jsx', 'host.jsx')) ||
      filesDiffer(path.join(extensionRoot, 'CSXS', 'manifest.xml'), path.join(extractedPluginDir, 'CSXS', 'manifest.xml'));

    // 1. Full backup of current installed plugin
    copyDirRecursive(extensionRoot, backupDir);

    // 2. Stash user-provided binaries in bin/ (keep everything except README.txt)
    const liveBinDir = path.join(extensionRoot, 'bin');
    let hasStashedBin = false;
    if (fs.existsSync(liveBinDir)) {
      const binEntries = fs.readdirSync(liveBinDir).filter((n) => n !== 'README.txt' && n !== '.DS_Store');
      if (binEntries.length > 0) {
        fs.mkdirSync(binStashDir, { recursive: true });
        for (const name of binEntries) {
          const src = path.join(liveBinDir, name);
          const dst = path.join(binStashDir, name);
          if (fs.statSync(src).isDirectory()) {
            copyDirRecursive(src, dst);
          } else {
            fs.copyFileSync(src, dst);
          }
        }
        hasStashedBin = true;
      }
    }

    // 3. Replace live plugin files with rollback guard
    try {
      clearDirContents(extensionRoot);
      copyDirRecursive(extractedPluginDir, extensionRoot);

      // Restore user's bundled FFmpeg binaries
      if (hasStashedBin) {
        copyDirRecursive(binStashDir, path.join(extensionRoot, 'bin'));
      }
    } catch (swapErr) {
      // Roll back cleanly to backup
      try {
        clearDirContents(extensionRoot);
        copyDirRecursive(backupDir, extensionRoot);
      } catch (rollbackErr) {}
      throw new Error(`替换插件文件失败，已自动回滚到原版本: ${swapErr.message}`);
    }

    return {
      ok: true,
      requiresAERestart,
      preservedBin: hasStashedBin
    };
  } finally {
    try {
      fs.rmSync(workDir, { recursive: true, force: true });
    } catch (e) {}
  }
}

async function performUpdate(options) {
  const {
    updateInfo,
    extensionRoot,
    mirrorPrefix,
    onStatus,
    cancelToken
  } = options;

  const emit = (stage, percent, detail) => {
    if (typeof onStatus === 'function') {
      onStatus({ stage, percent, detail });
    }
  };

  const installMode = updateInfo.installMode || detectInstallMode(extensionRoot);

  if (installMode.mode === 'dev-symlink') {
    return {
      ok: false,
      mode: 'dev-symlink',
      error: '当前处于源码软链开发模式，为避免覆盖本地 Git 代码，请直接在仓库目录执行 git pull 更新。'
    };
  }

  if (installMode.mode === 'manual' || installMode.mode === 'unknown') {
    return {
      ok: false,
      mode: 'manual',
      error: '当前插件目录没有写入权限，请点击「浏览器下载」手动安装最新版本。'
    };
  }

  const usePkg = installMode.mode === 'pkg-installer';
  const targetAsset = usePkg ? updateInfo.assets.pkg : updateInfo.assets.zip;
  if (!targetAsset || !targetAsset.url) {
    throw new Error(
      usePkg
        ? '该 Release 未包含 macOS .pkg 安装包，请点击「浏览器下载」手动更新。'
        : '该 Release 未包含 .zip 更新包，请点击「浏览器下载」手动更新。'
    );
  }

  const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-alpha-mp4-update-'));
  const downloadedFile = path.join(stageDir, targetAsset.name);
  const downloadUrl = buildMirroredUrl(targetAsset.url, mirrorPrefix);

  try {
    // Step 1: Download release asset
    emit('downloading', 5, `正在下载 ${targetAsset.name}...`);
    await downloadFileWithProgress(downloadUrl, downloadedFile, {
      currentVersion: updateInfo.currentVersion,
      cancelToken,
      onProgress: ({ downloadedBytes, totalBytes, percent }) => {
        const mbDone = (downloadedBytes / (1024 * 1024)).toFixed(2);
        const mbTotal = totalBytes > 0 ? ` / ${(totalBytes / (1024 * 1024)).toFixed(2)} MB` : ' MB';
        emit('downloading', Math.max(5, Math.min(80, Math.round(percent * 0.8))), `下载中 (${mbDone}${mbTotal})...`);
      }
    });

    // Step 2: Verify SHA256 if SHA256SUMS.txt is attached to the Release
    if (updateInfo.assets.checksums && updateInfo.assets.checksums.url) {
      emit('verifying', 84, '正在校验安装包 SHA256 完整性...');
      try {
        const sumsUrl = buildMirroredUrl(updateInfo.assets.checksums.url, mirrorPrefix);
        const sumsText = await httpGetText(sumsUrl, {
          currentVersion: updateInfo.currentVersion,
          timeoutMs: 10000
        });
        await verifySha256(downloadedFile, sumsText, targetAsset.name);
      } catch (verifyErr) {
        // Hard-fail on actual hash mismatch; only tolerate network glitch fetching optional checksums
        if (verifyErr.message && verifyErr.message.indexOf('SHA256 校验失败') >= 0) {
          throw verifyErr;
        }
      }
    }

    // Step 3A: macOS system directory -> hand off to native Apple Installer (.pkg)
    if (usePkg) {
      const downloadsDir = path.join(os.homedir(), 'Downloads');
      const persistentPkg = fs.existsSync(downloadsDir)
        ? path.join(downloadsDir, targetAsset.name)
        : downloadedFile;
      if (persistentPkg !== downloadedFile) {
        fs.copyFileSync(downloadedFile, persistentPkg);
      }
      emit('launching-installer', 95, '正在打开 macOS 原生安装向导...');
      await new Promise((resolve, reject) => {
        execFile('open', [persistentPkg], (err) => {
          if (err) reject(new Error(`无法启动安装向导: ${err.message}`));
          else resolve();
        });
      });
      emit('done', 100, '已唤起 macOS 安装向导，请按提示完成安装后重启 After Effects。');
      return {
        ok: true,
        mode: 'pkg-installer',
        pkgPath: persistentPkg,
        newVersion: updateInfo.latestVersion,
        requiresAERestart: true
      };
    }

    // Step 3B: User-writable directory -> extract, validate, and hot-replace with rollback
    emit('extracting', 88, '正在解压并校验更新包结构...');
    const extractDir = path.join(stageDir, 'extracted');
    await extractZipArchive(downloadedFile, extractDir);
    const extractedPluginDir = findPluginRootInExtracted(extractDir);

    emit('installing', 94, '正在原地更新插件文件（已自动备份与保留 bin/）...');
    const swapRes = applyHotReplaceUpdate(extractedPluginDir, extensionRoot);

    emit(
      'done',
      100,
      swapRes.requiresAERestart
        ? `已更新到 v${updateInfo.latestVersion}！核心脚本有变更，建议重启 AE（也可先点击重载面板）。`
        : `已成功更新到 v${updateInfo.latestVersion}！点击「立即重载面板」即可生效。`
    );

    return {
      ok: true,
      mode: 'hot-replace',
      newVersion: updateInfo.latestVersion,
      requiresAERestart: swapRes.requiresAERestart,
      preservedBin: swapRes.preservedBin
    };
  } finally {
    if (!usePkg) {
      try {
        fs.rmSync(stageDir, { recursive: true, force: true });
      } catch (e) {}
    }
  }
}

module.exports = {
  DEFAULT_REPO,
  CHECK_COOLDOWN_MS,
  parseVersion,
  compareVersions,
  getInstalledVersion,
  detectInstallMode,
  buildMirroredUrl,
  shouldAutoCheck,
  downloadFileWithProgress,
  parseChecksumsText,
  computeFileSha256,
  verifySha256,
  pickReleaseAssets,
  checkForUpdates,
  extractZipArchive,
  findPluginRootInExtracted,
  applyHotReplaceUpdate,
  performUpdate
};
