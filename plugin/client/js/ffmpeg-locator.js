'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

function getManagedBinDir() {
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'AlphaMP4Exporter', 'bin');
  }
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    return path.join(appData, 'AlphaMP4Exporter', 'bin');
  }
  return path.join(os.homedir(), '.local', 'share', 'AlphaMP4Exporter', 'bin');
}

function getManagedFfmpegPath() {
  const exe = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  return path.join(getManagedBinDir(), exe);
}

function isExecutableFile(filePath) {
  if (!filePath) return false;
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    if (process.platform !== 'win32') {
      fs.accessSync(filePath, fs.constants.X_OK);
    }
    return true;
  } catch (e) {
    return false;
  }
}

function probeEncoders(binPath, timeoutMs) {
  return new Promise((resolve) => {
    execFile(
      binPath,
      ['-hide_banner', '-encoders'],
      { timeout: timeoutMs || 4000, windowsHide: true, maxBuffer: 2 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          resolve({ checked: false, hasLibx264: false, hasLibx265: false, hasLibwebp: false });
          return;
        }
        const text = String(stdout || stderr || '');
        resolve({
          checked: true,
          hasLibx264: /\blibx264\b/i.test(text),
          hasLibx265: /\blibx265\b/i.test(text),
          hasLibwebp: /\blibwebp(_anim)?\b/i.test(text)
        });
      }
    );
  });
}

function probeBinary(binPath, timeoutMs) {
  return new Promise((resolve) => {
    execFile(
      binPath,
      ['-version'],
      { timeout: timeoutMs || 4000, windowsHide: true },
      async (err, stdout, stderr) => {
        if (err) {
          resolve({ ok: false, error: err.message || String(err) });
          return;
        }
        const output = String(stdout || stderr || '');
        const firstLine = output.split(/\r?\n/)[0] || '';
        const match = firstLine.match(/ffmpeg version\s+([^\s]+)/i);
        const version = match ? match[1] : firstLine.trim();
        let hasLibx264 = /--enable-libx264/i.test(output);
        let hasLibx265 = /--enable-libx265/i.test(output);
        let hasLibwebp = /--enable-libwebp/i.test(output);

        // Some static builds omit configure flags in -version; verify directly via -encoders
        if (!hasLibx264 || !hasLibx265 || !hasLibwebp) {
          const enc = await probeEncoders(binPath, timeoutMs);
          if (enc.checked) {
            hasLibx264 = hasLibx264 || enc.hasLibx264;
            hasLibx265 = hasLibx265 || enc.hasLibx265;
            hasLibwebp = hasLibwebp || enc.hasLibwebp;
          }
        }

        resolve({
          ok: true,
          path: binPath,
          version,
          rawLine: firstLine.trim(),
          hasLibx264,
          hasLibx265,
          hasLibwebp
        });
      }
    );
  });
}

function getToolCandidatePaths(toolBaseName, extensionRoot) {
  const platform = process.platform;
  const arch = process.arch;
  const exe = platform === 'win32' ? `${toolBaseName}.exe` : toolBaseName;
  const candidates = [];

  if (extensionRoot) {
    const binDir = path.join(extensionRoot, 'bin');
    candidates.push(path.join(binDir, `${platform}-${arch}`, exe));
    candidates.push(path.join(binDir, platform, exe));
    candidates.push(path.join(binDir, exe));
  }

  candidates.push(path.join(getManagedBinDir(), exe));

  const envPath = process.env.PATH || '';
  const pathSep = platform === 'win32' ? ';' : ':';
  for (const dir of envPath.split(pathSep)) {
    if (dir && dir.trim()) {
      candidates.push(path.join(dir.trim(), exe));
    }
  }

  if (platform === 'darwin') {
    candidates.push(`/opt/homebrew/bin/${exe}`);
    candidates.push(`/usr/local/bin/${exe}`);
    candidates.push(`/opt/local/bin/${exe}`);
    candidates.push(`/usr/bin/${exe}`);
  } else if (platform === 'win32') {
    candidates.push(`C:\\libwebp\\bin\\${exe}`);
    candidates.push(`C:\\Program Files\\libwebp\\bin\\${exe}`);
    candidates.push(`C:\\ffmpeg\\bin\\${exe}`);
  } else {
    candidates.push(`/usr/bin/${exe}`);
    candidates.push(`/usr/local/bin/${exe}`);
  }

  const seen = new Set();
  return candidates.filter((p) => {
    const key = platform === 'win32' ? p.toLowerCase() : p;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function locateWebpTools(options) {
  const opts = options || {};
  let img2webpPath = '';
  let cwebpPath = '';

  for (const p of getToolCandidatePaths('img2webp', opts.extensionRoot)) {
    if (isExecutableFile(p)) {
      img2webpPath = p;
      break;
    }
  }
  for (const p of getToolCandidatePaths('cwebp', opts.extensionRoot)) {
    if (isExecutableFile(p)) {
      cwebpPath = p;
      break;
    }
  }

  return {
    hasImg2webp: Boolean(img2webpPath),
    img2webpPath,
    hasCwebp: Boolean(cwebpPath),
    cwebpPath
  };
}

function getCandidatePaths(extensionRoot, customPath) {
  const platform = process.platform;
  const arch = process.arch;
  const exe = platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  const candidates = [];

  // 1. User manually configured path takes precedence if explicitly set
  if (customPath && customPath.trim()) {
    candidates.push({ source: 'custom', path: customPath.trim() });
  }

  // 2. Bundled plugin bin/ directory
  if (extensionRoot) {
    const binDir = path.join(extensionRoot, 'bin');
    candidates.push({ source: 'bundled', path: path.join(binDir, `${platform}-${arch}`, exe) });
    candidates.push({ source: 'bundled', path: path.join(binDir, platform, exe) });
    candidates.push({ source: 'bundled', path: path.join(binDir, exe) });
  }

  // 3. One-click managed FFmpeg installed into user Application Support / AppData
  candidates.push({ source: 'managed', path: getManagedFfmpegPath() });

  // 4. System PATH entries
  const envPath = process.env.PATH || '';
  const pathSep = platform === 'win32' ? ';' : ':';
  for (const dir of envPath.split(pathSep)) {
    if (dir && dir.trim()) {
      candidates.push({ source: 'system', path: path.join(dir.trim(), exe) });
    }
  }

  // 5. Common platform installation paths (crucial on macOS where GUI apps miss Homebrew PATH)
  if (platform === 'darwin') {
    candidates.push({ source: 'system', path: '/opt/homebrew/bin/ffmpeg' });
    candidates.push({ source: 'system', path: '/usr/local/bin/ffmpeg' });
    candidates.push({ source: 'system', path: '/opt/local/bin/ffmpeg' });
    candidates.push({ source: 'system', path: '/usr/bin/ffmpeg' });
  } else if (platform === 'win32') {
    candidates.push({ source: 'system', path: 'C:\\ffmpeg\\bin\\ffmpeg.exe' });
    candidates.push({ source: 'system', path: 'C:\\Program Files\\ffmpeg\\bin\\ffmpeg.exe' });
    candidates.push({ source: 'system', path: 'C:\\Program Files (x86)\\ffmpeg\\bin\\ffmpeg.exe' });
  } else {
    candidates.push({ source: 'system', path: '/usr/bin/ffmpeg' });
    candidates.push({ source: 'system', path: '/usr/local/bin/ffmpeg' });
  }

  // Deduplicate while preserving priority order
  const seen = new Set();
  return candidates.filter((c) => {
    const key = platform === 'win32' ? c.path.toLowerCase() : c.path;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

async function locateFFmpeg(options) {
  const opts = options || {};
  const candidates = getCandidatePaths(opts.extensionRoot, opts.customPath);
  const webpTools = locateWebpTools(opts);

  for (const candidate of candidates) {
    if (!isExecutableFile(candidate.path)) continue;
    const probe = await probeBinary(candidate.path);
    if (probe.ok) {
      return {
        found: true,
        source: candidate.source,
        path: probe.path,
        version: probe.version,
        rawLine: probe.rawLine,
        hasLibx264: probe.hasLibx264,
        hasLibx265: probe.hasLibx265,
        hasLibwebp: probe.hasLibwebp,
        hasImg2webp: webpTools.hasImg2webp,
        img2webpPath: webpTools.img2webpPath,
        hasCwebp: webpTools.hasCwebp,
        cwebpPath: webpTools.cwebpPath,
        canExportWebp: Boolean(probe.hasLibwebp || webpTools.hasImg2webp)
      };
    }
  }

  return {
    found: false,
    source: null,
    path: '',
    version: '',
    hasLibx264: false,
    hasLibx265: false,
    hasLibwebp: false,
    hasImg2webp: webpTools.hasImg2webp,
    img2webpPath: webpTools.img2webpPath,
    hasCwebp: webpTools.hasCwebp,
    cwebpPath: webpTools.cwebpPath,
    canExportWebp: false,
    error: '未找到可用的 FFmpeg，可点击「一键安装 FFmpeg」自动部署，或安装本机 FFmpeg / 手动指定路径。'
  };
}

module.exports = {
  getManagedBinDir,
  getManagedFfmpegPath,
  locateFFmpeg,
  locateWebpTools,
  getToolCandidatePaths,
  probeBinary,
  probeEncoders,
  getCandidatePaths,
  isExecutableFile
};
