'use strict';

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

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

function probeBinary(binPath, timeoutMs) {
  return new Promise((resolve) => {
    execFile(
      binPath,
      ['-version'],
      { timeout: timeoutMs || 4000, windowsHide: true },
      (err, stdout, stderr) => {
        if (err) {
          resolve({ ok: false, error: err.message || String(err) });
          return;
        }
        const output = String(stdout || stderr || '');
        const firstLine = output.split(/\r?\n/)[0] || '';
        const match = firstLine.match(/ffmpeg version\s+([^\s]+)/i);
        const version = match ? match[1] : firstLine.trim();
        const hasLibx264 = /--enable-libx264/i.test(output);
        const hasLibx265 = /--enable-libx265/i.test(output);
        resolve({
          ok: true,
          path: binPath,
          version,
          rawLine: firstLine.trim(),
          hasLibx264,
          hasLibx265
        });
      }
    );
  });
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

  // 3. System PATH entries
  const envPath = process.env.PATH || '';
  const pathSep = platform === 'win32' ? ';' : ':';
  for (const dir of envPath.split(pathSep)) {
    if (dir && dir.trim()) {
      candidates.push({ source: 'system', path: path.join(dir.trim(), exe) });
    }
  }

  // 4. Common platform installation paths (crucial on macOS where GUI apps miss Homebrew PATH)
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
        hasLibx265: probe.hasLibx265
      };
    }
  }

  return {
    found: false,
    source: null,
    path: '',
    version: '',
    error: '未找到可用的 FFmpeg，请安装 FFmpeg（如 brew install ffmpeg）、放入插件 bin/ 目录或在高级设置中手动指定路径。'
  };
}

module.exports = {
  locateFFmpeg,
  probeBinary,
  getCandidatePaths,
  isExecutableFile
};
