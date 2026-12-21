'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const {
  buildFfmpegArgs,
  computeScaledDimensions,
  computeEffectiveFps,
  resolveLoopCount,
  buildWebpFfmpegArgs,
  buildPngExtractArgs,
  buildImg2WebpArgs,
  buildSingleFrameFfmpegArgs
} = require('./ffmpeg-builder');
const { buildVapcPayload, injectVapcBox } = require('./vapc-injector');
const pngCompressor = require('./png-compressor');

function sanitizeFilename(name) {
  const cleaned = String(name || 'composition')
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, '_')
    .replace(/\s+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^[._]+|[._]+$/g, '');
  return cleaned || 'composition';
}

function resolveBaseName(compName, outputPrefix, totalComps) {
  const safeComp = sanitizeFilename(compName);
  const rawPrefix = typeof outputPrefix === 'string' ? outputPrefix.trim() : '';
  if (!rawPrefix) return safeComp;
  const safePrefix = sanitizeFilename(rawPrefix);
  if ((Number(totalComps) || 1) > 1) {
    return `${safePrefix}_${safeComp}`;
  }
  return safePrefix;
}

function resolveOutputDir(preferredDir, projectPath) {
  let targetDir = '';
  if (preferredDir && preferredDir.trim()) {
    targetDir = preferredDir.trim();
  } else if (projectPath && projectPath.trim()) {
    targetDir = path.dirname(projectPath.trim());
  } else {
    targetDir = path.join(os.homedir(), 'Desktop');
  }
  fs.mkdirSync(targetDir, { recursive: true });
  return targetDir;
}

function resolveOutputFilePath(outputDir, compName, sceneSuffix, conflictStrategy, ext) {
  const safeExt = (ext || 'mp4').replace(/^\./, '');
  const cleanName = sanitizeFilename(compName);
  const safeBase = sceneSuffix ? `${cleanName}_${sceneSuffix}` : cleanName;
  const firstPath = path.join(outputDir, `${safeBase}.${safeExt}`);
  if (conflictStrategy === 'overwrite' || !fs.existsSync(firstPath)) {
    return firstPath;
  }
  for (let i = 1; i <= 9999; i++) {
    const candidate = path.join(outputDir, `${safeBase}_${i}.${safeExt}`);
    if (!fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return path.join(outputDir, `${safeBase}_${Date.now()}.${safeExt}`);
}

function resolvePngSequenceDir(outputDir, baseName, conflictStrategy) {
  const cleanBase = sanitizeFilename(baseName);
  const dirBase = `${cleanBase}_png`;
  const firstDir = path.join(outputDir, dirBase);
  if (conflictStrategy === 'overwrite' || !fs.existsSync(firstDir)) {
    fs.mkdirSync(firstDir, { recursive: true });
    return { dirPath: firstDir, filePrefix: cleanBase };
  }
  for (let i = 1; i <= 9999; i++) {
    const candidate = path.join(outputDir, `${dirBase}_${i}`);
    if (!fs.existsSync(candidate)) {
      fs.mkdirSync(candidate, { recursive: true });
      return { dirPath: candidate, filePrefix: cleanBase };
    }
  }
  const fallback = path.join(outputDir, `${dirBase}_${Date.now()}`);
  fs.mkdirSync(fallback, { recursive: true });
  return { dirPath: fallback, filePrefix: cleanBase };
}

function resolveSingleFramePath(outputDir, baseName, frameIndex, ext, conflictStrategy) {
  const safeExt = (ext || 'png').replace(/^\./, '');
  const padded = String(Math.max(0, Math.round(Number(frameIndex) || 0))).padStart(5, '0');
  return resolveOutputFilePath(outputDir, baseName, `f${padded}`, conflictStrategy, safeExt);
}

function scanImageSequence(tempDir, ext) {
  const entries = fs.readdirSync(tempDir);
  const matched = [];
  const safeExt = (ext || 'png').replace(/^\./, '').toLowerCase();
  const extPattern = (safeExt === 'tif' || safeExt === 'tiff') ? 'tiff?' : safeExt;
  const regex = new RegExp(`^frame_(\\d+)\\.${extPattern}$`, 'i');

  for (const name of entries) {
    const m = name.match(regex);
    if (m) {
      matched.push({
        name,
        index: parseInt(m[1], 10),
        digits: m[1].length
      });
    }
  }

  matched.sort((a, b) => a.index - b.index);
  if (matched.length === 0) {
    return { count: 0, startNumber: 0, digitWidth: 5, inputPattern: '' };
  }

  const startNumber = matched[0].index;
  const digitWidth = matched[0].digits;
  const actualExt = path.extname(matched[0].name).slice(1);
  const inputPattern = path.join(tempDir, `frame_%0${digitWidth}d.${actualExt}`);

  return {
    count: matched.length,
    startNumber,
    digitWidth,
    inputPattern
  };
}

function scanPngSequence(tempDir) {
  return scanImageSequence(tempDir, 'png');
}

function findIntermediateVideo(tempDir, preferredPath) {
  if (preferredPath && fs.existsSync(preferredPath)) {
    return preferredPath;
  }
  const entries = fs.readdirSync(tempDir);
  const vid = entries.find((f) => /\.(mov|avi|mp4|mkv)$/i.test(f));
  return vid ? path.join(tempDir, vid) : '';
}

function computeTargetFps(compFps, fpsMode, customFps) {
  if (fpsMode === 'comp') return Number(compFps) || 30;
  if (fpsMode === 'custom') {
    const v = Number(customFps);
    return v >= 1 && v <= 120 ? v : (Number(compFps) || 30);
  }
  const presetVal = Number(fpsMode);
  return presetVal > 0 ? presetVal : (Number(compFps) || 30);
}

function runFFmpegWithProgress(ffmpegPath, args, totalFrames, onProgress, cancelToken) {
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpegPath, args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });

    let stderrBuffer = '';
    let stdoutRemainder = '';
    let cancelled = false;
    let lastEncodedFrame = 0;

    const onCancel = () => {
      cancelled = true;
      try {
        child.kill('SIGTERM');
      } catch (e) {}
    };

    if (cancelToken) {
      if (cancelToken.cancelled) {
        onCancel();
      } else {
        cancelToken.listeners.push(onCancel);
      }
    }

    child.stdout.on('data', (chunk) => {
      stdoutRemainder += chunk.toString('utf8');
      const lines = stdoutRemainder.split(/\r?\n/);
      stdoutRemainder = lines.pop() || '';
      for (const line of lines) {
        if (line.startsWith('frame=')) {
          const currentFrame = parseInt(line.slice(6).trim(), 10);
          if (!Number.isNaN(currentFrame)) {
            if (currentFrame > lastEncodedFrame) lastEncodedFrame = currentFrame;
            if (totalFrames > 0 && typeof onProgress === 'function') {
              const pct = Math.min(99, Math.max(0, Math.round((currentFrame / totalFrames) * 100)));
              onProgress(pct, currentFrame);
            }
          }
        } else if (line.trim() === 'progress=end') {
          if (typeof onProgress === 'function') {
            onProgress(100, lastEncodedFrame || totalFrames);
          }
        }
      }
    });

    child.stderr.on('data', (chunk) => {
      stderrBuffer += chunk.toString('utf8');
      if (stderrBuffer.length > 8192) {
        stderrBuffer = stderrBuffer.slice(-8192);
      }
    });

    child.on('error', (err) => {
      reject(new Error(`启动 FFmpeg 失败: ${err.message}`));
    });

    child.on('close', (code) => {
      if (cancelled) {
        reject(new Error('EXPORT_CANCELLED'));
        return;
      }
      if (code !== 0) {
        const msg = stderrBuffer.trim() || `FFmpeg 异常退出 (code=${code})`;
        reject(new Error(msg));
        return;
      }
      resolve({ ok: true, encodedFrames: lastEncodedFrame });
    });
  });
}

function createCancelToken() {
  return {
    cancelled: false,
    listeners: [],
    cancel() {
      if (this.cancelled) return;
      this.cancelled = true;
      for (const fn of this.listeners) {
        try {
          fn();
        } catch (e) {}
      }
    }
  };
}

function cleanupDirSafe(dirPath) {
  if (!dirPath) return;
  try {
    fs.rmSync(dirPath, { recursive: true, force: true });
  } catch (e) {
    // Fallback for older Node versions without rmSync
    try {
      if (fs.existsSync(dirPath)) {
        for (const f of fs.readdirSync(dirPath)) {
          fs.unlinkSync(path.join(dirPath, f));
        }
        fs.rmdirSync(dirPath);
      }
    } catch (e2) {}
  }
}

/**
 * Encode an already-rendered intermediate file (ProRes 4444 .mov or PNG/TIFF sequence)
 * into one transparent MP4. Also exported separately for direct integration testing.
 */
async function encodeIntermediateToAlphaMp4(params) {
  const {
    ffmpegPath,
    tempDir,
    inputMode,
    ext,
    renderedFilePath,
    expectedFrames,
    sourceWidth,
    sourceHeight,
    renderedFps,
    outputFps,
    audioPath,
    outputPath,
    sceneId,
    sceneConfig,
    globalConfig,
    onProgress,
    cancelToken
  } = params;

  const mode = inputMode === 'video' ? 'video' : 'sequence';
  const startTime = Date.now();

  let inputVideoPath = '';
  let inputPattern = '';
  let startNumber = 0;
  let estOutFrames = Math.max(1, Number(expectedFrames) || 1);

  if (mode === 'video') {
    inputVideoPath = findIntermediateVideo(tempDir, renderedFilePath);
    if (!inputVideoPath) {
      throw new Error('未在临时目录中找到 AE 渲染的带透明通道中间视频文件');
    }
    estOutFrames = Math.max(1, Math.round((estOutFrames / renderedFps) * outputFps));
  } else {
    const seq = scanImageSequence(tempDir, ext || 'png');
    if (seq.count === 0) {
      throw new Error('未在临时渲染目录中找到任何序列帧，请检查合成时长与工作区设置');
    }
    inputPattern = seq.inputPattern;
    startNumber = seq.startNumber;
    estOutFrames = Math.max(1, Math.round((seq.count / renderedFps) * outputFps));
  }

  const hasValidAudio = mode === 'video'
    ? Boolean(globalConfig.includeAudio)
    : Boolean(
        globalConfig.includeAudio &&
          audioPath &&
          fs.existsSync(audioPath) &&
          fs.statSync(audioPath).size > 44
      );

  const built = buildFfmpegArgs({
    inputMode: mode,
    inputVideoPath,
    inputPattern,
    startNumber,
    inputFps: renderedFps,
    outputFps,
    sourceWidth,
    sourceHeight,
    scaleMode: globalConfig.scaleMode,
    scalePercent: globalConfig.scalePercent,
    customWidth: globalConfig.customWidth,
    customHeight: globalConfig.customHeight,
    layout: sceneConfig.layout,
    alphaHalfScale: sceneConfig.alphaHalfScale,
    pixelAlign: sceneConfig.pixelAlign,
    codec: sceneConfig.codec,
    rateControl: sceneConfig.rateControl,
    crf: sceneConfig.crf,
    bitrateKbps: sceneConfig.bitrateKbps,
    encodePreset: sceneConfig.encodePreset,
    h264Profile: sceneConfig.h264Profile,
    includeAudio: hasValidAudio,
    audioPath: hasValidAudio ? audioPath : '',
    outputPath
  });

  const ffRes = await runFFmpegWithProgress(ffmpegPath, built.args, estOutFrames, onProgress, cancelToken);
  const actualFrames = (ffRes && ffRes.encodedFrames > 0) ? ffRes.encodedFrames : estOutFrames;

  let vapcPayload = null;
  if (sceneConfig.enableVapc) {
    vapcPayload = buildVapcPayload({
      frameCount: actualFrames,
      fps: outputFps,
      geometry: built.geometry,
      isVapx: 0,
      orien: 0
    });
    injectVapcBox(outputPath, vapcPayload);
  }

  const stat = fs.statSync(outputPath);
  return {
    sceneId,
    outputPath,
    fileName: path.basename(outputPath),
    fileSize: stat.size,
    elapsedMs: Date.now() - startTime,
    codec: built.codec,
    fps: outputFps,
    frameCount: actualFrames,
    hasAudio: built.hasAudio,
    hasVapc: Boolean(vapcPayload),
    vapcPayload,
    geometry: built.geometry
  };
}

function runProcessSimple(binPath, args, spawnOpts, cancelToken) {
  return new Promise((resolve, reject) => {
    const child = spawn(binPath, args, Object.assign({
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    }, spawnOpts || {}));

    let stderrBuffer = '';
    let cancelled = false;

    const onCancel = () => {
      cancelled = true;
      try {
        child.kill('SIGTERM');
      } catch (e) {}
    };

    if (cancelToken) {
      if (cancelToken.cancelled) {
        onCancel();
      } else {
        cancelToken.listeners.push(onCancel);
      }
    }

    child.stderr.on('data', (chunk) => {
      stderrBuffer += chunk.toString('utf8');
      if (stderrBuffer.length > 8192) stderrBuffer = stderrBuffer.slice(-8192);
    });

    child.on('error', (err) => {
      reject(new Error(`启动 ${path.basename(binPath)} 失败: ${err.message}`));
    });

    child.on('close', (code) => {
      if (cancelled) {
        reject(new Error('EXPORT_CANCELLED'));
        return;
      }
      if (code !== 0) {
        reject(new Error(stderrBuffer.trim() || `${path.basename(binPath)} 异常退出 (code=${code})`));
        return;
      }
      resolve({ ok: true });
    });
  });
}

function resolveIntermediateInput(params) {
  const mode = params.inputMode === 'video' ? 'video' : 'sequence';
  const renderedFps = Math.max(1, Number(params.renderedFps) || 30);
  const outputFps = Math.max(1, Number(params.outputFps) || renderedFps);

  if (mode === 'video') {
    const inputVideoPath = findIntermediateVideo(params.tempDir, params.renderedFilePath);
    if (!inputVideoPath) {
      throw new Error('未在临时目录中找到 AE 渲染的带透明通道中间视频文件');
    }
    const baseFrames = Math.max(1, Number(params.expectedFrames) || 1);
    const estOutFrames = Math.max(1, Math.round((baseFrames / renderedFps) * outputFps));
    return { mode, inputVideoPath, inputPattern: '', startNumber: 0, estOutFrames };
  }

  const seq = scanImageSequence(params.tempDir, params.ext || 'png');
  if (seq.count === 0) {
    throw new Error('未在临时渲染目录中找到任何序列帧，请检查合成时长与工作区设置');
  }
  const estOutFrames = Math.max(1, Math.round((seq.count / renderedFps) * outputFps));
  return {
    mode,
    inputVideoPath: '',
    inputPattern: seq.inputPattern,
    startNumber: seq.startNumber,
    estOutFrames
  };
}

function listPngFramesInDir(dirPath, prefix) {
  const entries = fs.readdirSync(dirPath);
  const escaped = prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const regex = new RegExp(`^${escaped}_(\\d+)\\.png$`, 'i');
  const matched = [];
  for (const name of entries) {
    const m = name.match(regex);
    if (m) {
      matched.push({ name, index: parseInt(m[1], 10) });
    }
  }
  matched.sort((a, b) => a.index - b.index);
  return matched.map((m) => m.name);
}

/**
 * Encode an already-rendered Straight-Alpha intermediate into transparent animated WebP.
 * Supports dual engine (FFmpeg libwebp_anim primary, FFmpeg extract + img2webp fallback)
 * and intelligent two-stage target file size control (binary search quality + optional scale/fps fallback).
 */
async function encodeIntermediateToWebp(params) {
  const {
    ffmpegPath,
    hasLibwebp,
    img2webpPath,
    tempDir,
    inputMode,
    ext,
    renderedFilePath,
    expectedFrames,
    sourceWidth,
    sourceHeight,
    durationSec,
    renderedFps,
    compFps,
    outputPath,
    sceneConfig,
    onProgress,
    cancelToken
  } = params;

  const useFfmpegWebp = Boolean(hasLibwebp);
  const useImg2Webp = !useFfmpegWebp && Boolean(img2webpPath);
  if (!useFfmpegWebp && !useImg2Webp) {
    throw new Error(
      '当前 FFmpeg 未编译 libwebp 编码器，且未检测到本机 img2webp。请在「环境体检」中点击「一键安装 FFmpeg」（macOS 也可运行 brew install webp）。'
    );
  }

  const startTime = Date.now();
  const fpsPlan = computeEffectiveFps({
    compFps: compFps || renderedFps,
    durationSec: durationSec || ((Number(expectedFrames) || 1) / Math.max(1, Number(renderedFps) || 30)),
    fpsMode: sceneConfig.fpsMode,
    customFps: sceneConfig.customFps,
    maxFramesEnabled: sceneConfig.maxFramesEnabled,
    maxFrames: sceneConfig.maxFrames
  });

  const baseOutputFps = fpsPlan.outputFps;
  const targetSizeEnabled = Boolean(sceneConfig.targetSizeEnabled);
  const targetKB = Math.max(10, Math.round(Number(sceneConfig.targetSizeKB) || 500));
  const targetBytes = targetKB * 1024;
  // Target size search requires lossy quality control
  const effectiveLossless = targetSizeEnabled ? false : Boolean(sceneConfig.lossless);
  const userQuality = Math.max(1, Math.min(100, Math.round(Number(sceneConfig.quality != null ? sceneConfig.quality : 75))));
  const minQuality = Math.max(5, Math.min(userQuality, Math.round(Number(sceneConfig.minQuality != null ? sceneConfig.minQuality : 30))));
  const loop = resolveLoopCount(sceneConfig.loopMode, sceneConfig.loopCount);
  const engine = useFfmpegWebp ? 'ffmpeg-libwebp' : 'img2webp';

  const workTmpDir = path.join(tempDir, `webp_work_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`);
  fs.mkdirSync(workTmpDir, { recursive: true });

  // Cache extracted PNG frame directories by (extraScale, stageFps) for fast img2webp binary search
  const frameCache = new Map();
  let trialCounter = 0;

  async function ensureFramesForImg2Webp(extraScale, stageFps, stageLabel) {
    const key = `${extraScale.toFixed(3)}_${stageFps.toFixed(3)}`;
    if (frameCache.has(key)) return frameCache.get(key);

    const resolved = resolveIntermediateInput({
      tempDir,
      inputMode,
      ext,
      renderedFilePath,
      expectedFrames,
      renderedFps,
      outputFps: stageFps
    });

    const framesDir = path.join(workTmpDir, `frames_${frameCache.size}`);
    fs.mkdirSync(framesDir, { recursive: true });

    const extractBuilt = buildPngExtractArgs({
      inputMode: resolved.mode,
      inputVideoPath: resolved.inputVideoPath,
      inputPattern: resolved.inputPattern,
      startNumber: resolved.startNumber,
      inputFps: renderedFps,
      outputFps: stageFps,
      sourceWidth,
      sourceHeight,
      scaleMode: sceneConfig.scaleMode,
      scaleMultiplier: sceneConfig.scaleMultiplier,
      customWidth: sceneConfig.customWidth,
      customHeight: sceneConfig.customHeight,
      extraMultiplier: extraScale,
      startNumberOut: 0,
      outputPattern: path.join(framesDir, 'f_%05d.png')
    });

    await runFFmpegWithProgress(
      ffmpegPath,
      extractBuilt.args,
      resolved.estOutFrames,
      (pct) => {
        if (typeof onProgress === 'function') {
          onProgress(Math.min(45, Math.round(pct * 0.45)), `${stageLabel}准备 PNG 帧 (${pct}%)...`);
        }
      },
      cancelToken
    );

    const frameFiles = listPngFramesInDir(framesDir, 'f');
    if (frameFiles.length === 0) {
      throw new Error('FFmpeg 未能提取出用于编码 WebP 的有效帧');
    }

    const entry = {
      framesDir,
      frameFiles,
      width: extractBuilt.width,
      height: extractBuilt.height,
      frameCount: frameFiles.length
    };
    frameCache.set(key, entry);
    return entry;
  }

  async function encodeSingleTrial({ quality, lossless, extraScale, stageFps, destPath, progressBase, progressSpan, statusText }) {
    if (cancelToken && cancelToken.cancelled) {
      throw new Error('EXPORT_CANCELLED');
    }

    const resolved = resolveIntermediateInput({
      tempDir,
      inputMode,
      ext,
      renderedFilePath,
      expectedFrames,
      renderedFps,
      outputFps: stageFps
    });

    if (useFfmpegWebp) {
      const built = buildWebpFfmpegArgs({
        inputMode: resolved.mode,
        inputVideoPath: resolved.inputVideoPath,
        inputPattern: resolved.inputPattern,
        startNumber: resolved.startNumber,
        inputFps: renderedFps,
        outputFps: stageFps,
        sourceWidth,
        sourceHeight,
        scaleMode: sceneConfig.scaleMode,
        scaleMultiplier: sceneConfig.scaleMultiplier,
        customWidth: sceneConfig.customWidth,
        customHeight: sceneConfig.customHeight,
        extraMultiplier: extraScale,
        lossless,
        quality,
        compressionLevel: sceneConfig.compressionLevel,
        preset: sceneConfig.preset,
        loopMode: sceneConfig.loopMode,
        loopCount: sceneConfig.loopCount,
        outputPath: destPath
      });

      const ffRes = await runFFmpegWithProgress(
        ffmpegPath,
        built.args,
        resolved.estOutFrames,
        (pct) => {
          if (typeof onProgress === 'function') {
            const mapped = Math.min(99, Math.round(progressBase + (pct / 100) * progressSpan));
            onProgress(mapped, statusText);
          }
        },
        cancelToken
      );

      const stat = fs.statSync(destPath);
      return {
        path: destPath,
        size: stat.size,
        quality,
        lossless,
        extraScale,
        fps: stageFps,
        width: built.width,
        height: built.height,
        frameCount: (ffRes && ffRes.encodedFrames > 0) ? ffRes.encodedFrames : resolved.estOutFrames
      };
    }

    // Fallback engine: FFmpeg PNG extract + img2webp
    const cached = await ensureFramesForImg2Webp(extraScale, stageFps, statusText ? `${statusText} · ` : '');
    if (typeof onProgress === 'function') {
      onProgress(Math.min(95, Math.round(progressBase + progressSpan * 0.5)), statusText);
    }

    const imgBuilt = buildImg2WebpArgs({
      frameFiles: cached.frameFiles,
      outputFps: stageFps,
      lossless,
      quality,
      compressionLevel: sceneConfig.compressionLevel,
      loopMode: sceneConfig.loopMode,
      loopCount: sceneConfig.loopCount,
      outputPath: destPath
    });

    await runProcessSimple(img2webpPath, imgBuilt.args, { cwd: cached.framesDir }, cancelToken);
    const stat = fs.statSync(destPath);
    if (typeof onProgress === 'function') {
      onProgress(Math.min(99, Math.round(progressBase + progressSpan)), statusText);
    }
    return {
      path: destPath,
      size: stat.size,
      quality,
      lossless,
      extraScale,
      fps: stageFps,
      width: cached.width,
      height: cached.height,
      frameCount: cached.frameCount
    };
  }

  try {
    // Simple direct encode (no target size limit)
    if (!targetSizeEnabled) {
      const trial = await encodeSingleTrial({
        quality: userQuality,
        lossless: effectiveLossless,
        extraScale: 1,
        stageFps: baseOutputFps,
        destPath: outputPath,
        progressBase: 5,
        progressSpan: 95,
        statusText: `WebP 编码中 (${effectiveLossless ? '无损' : `Q=${userQuality}`} · ${baseOutputFps} fps)...`
      });

      if (typeof onProgress === 'function') onProgress(100, 'WebP 编码完成');
      return {
        sceneId: 'webp',
        format: 'webp',
        outputPath,
        fileName: path.basename(outputPath),
        fileSize: trial.size,
        elapsedMs: Date.now() - startTime,
        codec: 'webp',
        engine,
        fps: trial.fps,
        frameCount: trial.frameCount,
        quality: trial.quality,
        lossless: trial.lossless,
        loop,
        geometry: {
          displayW: trial.width,
          displayH: trial.height,
          videoW: trial.width,
          videoH: trial.height
        },
        targetSizeControl: {
          enabled: false,
          targetBytes,
          targetKB,
          met: true,
          degraded: false,
          attempts: 1,
          finalQuality: trial.quality,
          finalScaleFactor: 1,
          finalFps: trial.fps
        }
      };
    }

    // Target File Size Control: Smart binary search over quality + optional scale/fps fallback
    let bestFitting = null;
    let smallestEver = null;

    function nextTrialPath() {
      trialCounter++;
      return path.join(workTmpDir, `trial_${trialCounter}.webp`);
    }

    function recordTrial(t) {
      if (!smallestEver || t.size < smallestEver.size) {
        smallestEver = t;
      }
      if (t.size <= targetBytes) {
        // Keep the highest quality (or largest scale/fps) that fits
        bestFitting = t;
      }
    }

    async function searchQualityForStage(extraScale, stageFps, stageTag, basePct, spanPct) {
      const stageDesc = stageTag ? `${stageTag} · ` : '';

      // Pass 1: try user's upper quality bound directly
      const highTrial = await encodeSingleTrial({
        quality: userQuality,
        lossless: false,
        extraScale,
        stageFps,
        destPath: nextTrialPath(),
        progressBase: basePct,
        progressSpan: spanPct * 0.25,
        statusText: `体积试探 #${trialCounter + 1} (${stageDesc}Q=${userQuality}, 目标 ≤${targetKB}KB)...`
      });
      recordTrial(highTrial);
      if (highTrial.size <= targetBytes) {
        return { met: true, winner: highTrial };
      }

      // If minQuality == userQuality, cannot lower quality further
      if (minQuality >= userQuality) {
        return { met: false, winner: highTrial };
      }

      // Pass 2: check lower bound minQuality
      const lowTrial = await encodeSingleTrial({
        quality: minQuality,
        lossless: false,
        extraScale,
        stageFps,
        destPath: nextTrialPath(),
        progressBase: basePct + spanPct * 0.25,
        progressSpan: spanPct * 0.25,
        statusText: `体积试探 #${trialCounter + 1} (${stageDesc}Q=${minQuality}, 上轮 ${(highTrial.size / 1024).toFixed(0)}KB)...`
      });
      recordTrial(lowTrial);
      if (lowTrial.size > targetBytes) {
        // Even minimum quality exceeds target at this scale/fps
        return { met: false, winner: lowTrial };
      }

      // Binary search in (minQuality, userQuality) for up to 4 iterations
      let lo = minQuality;
      let hi = userQuality;
      let stageBest = lowTrial;

      for (let iter = 0; iter < 4 && (hi - lo) > 2; iter++) {
        // Stop early if already within 95%-100% of target budget
        if (stageBest.size >= targetBytes * 0.95) break;

        const mid = Math.round((lo + hi) / 2);
        if (mid <= lo || mid >= hi) break;

        const midTrial = await encodeSingleTrial({
          quality: mid,
          lossless: false,
          extraScale,
          stageFps,
          destPath: nextTrialPath(),
          progressBase: basePct + spanPct * (0.5 + iter * 0.12),
          progressSpan: spanPct * 0.12,
          statusText: `体积二分 #${trialCounter + 1} (${stageDesc}Q=${mid}, 当前最佳 ${(stageBest.size / 1024).toFixed(0)}KB / ${targetKB}KB)...`
        });
        recordTrial(midTrial);

        if (midTrial.size <= targetBytes) {
          stageBest = midTrial;
          lo = mid;
        } else {
          hi = mid;
        }
      }

      return { met: true, winner: stageBest };
    }

    // Stage 1: Preserve original user scale & fps
    let stageRes = await searchQualityForStage(1, baseOutputFps, '', 5, 45);
    let degraded = false;

    // Stage 2: Optional auto-degrade fallback (scale first to preserve smooth motion, then fps >= 8)
    if (!stageRes.met && sceneConfig.autoDegradeFallback) {
      degraded = true;
      const scaleSteps = [0.85, 0.75, 0.6, 0.5];
      for (let i = 0; i < scaleSteps.length; i++) {
        const s = scaleSteps[i];
        const pctLabel = `${Math.round(s * 100)}%缩放`;
        stageRes = await searchQualityForStage(s, baseOutputFps, `兜底 ${pctLabel}`, 50 + i * 8, 8);
        if (stageRes.met) break;
      }

      if (!stageRes.met) {
        // Still over budget after 50% scale: gently lower FPS down to minimum 8fps
        const fpsRatios = [0.75, 0.6, 0.5];
        const fpsCandidates = [];
        for (const r of fpsRatios) {
          const candidateFps = Math.max(8, Math.round(baseOutputFps * r));
          if (candidateFps < baseOutputFps && !fpsCandidates.includes(candidateFps)) {
            fpsCandidates.push(candidateFps);
          }
        }
        const finalScale = scaleSteps[scaleSteps.length - 1];
        for (let i = 0; i < fpsCandidates.length; i++) {
          const f = fpsCandidates[i];
          stageRes = await searchQualityForStage(finalScale, f, `兜底 50%缩放·${f}fps`, 82 + i * 5, 5);
          if (stageRes.met) break;
        }
      }
    }

    const winner = bestFitting || smallestEver;
    if (!winner || !fs.existsSync(winner.path)) {
      throw new Error('WebP 体积控制编码未能生成有效输出文件');
    }

    fs.copyFileSync(winner.path, outputPath);
    const finalSize = fs.statSync(outputPath).size;
    const met = finalSize <= targetBytes;

    if (typeof onProgress === 'function') {
      onProgress(100, met ? `WebP 达标 (${(finalSize / 1024).toFixed(0)} KB ≤ ${targetKB} KB)` : `WebP 已输出最小结果 (${(finalSize / 1024).toFixed(0)} KB)`);
    }

    return {
      sceneId: 'webp',
      format: 'webp',
      outputPath,
      fileName: path.basename(outputPath),
      fileSize: finalSize,
      elapsedMs: Date.now() - startTime,
      codec: 'webp',
      engine,
      fps: winner.fps,
      frameCount: winner.frameCount,
      quality: winner.quality,
      lossless: false,
      loop,
      geometry: {
        displayW: winner.width,
        displayH: winner.height,
        videoW: winner.width,
        videoH: winner.height
      },
      targetSizeControl: {
        enabled: true,
        targetBytes,
        targetKB,
        met,
        degraded: degraded && (winner.extraScale < 0.999 || Math.abs(winner.fps - baseOutputFps) > 0.01),
        attempts: trialCounter,
        finalQuality: winner.quality,
        finalScaleFactor: winner.extraScale,
        finalFps: winner.fps
      }
    };
  } finally {
    cleanupDirSafe(workTmpDir);
  }
}

/**
 * Encode an already-rendered Straight-Alpha intermediate into lossless 32-bit RGBA PNG sequence
 * inside an isolated subfolder: <baseName>_png/<baseName>_00000.png
 */
async function encodeIntermediateToPngSequence(params) {
  const {
    ffmpegPath,
    tempDir,
    inputMode,
    ext,
    renderedFilePath,
    expectedFrames,
    sourceWidth,
    sourceHeight,
    durationSec,
    renderedFps,
    compFps,
    outputDir,
    baseName,
    conflictStrategy,
    sceneConfig,
    onProgress,
    cancelToken
  } = params;

  const startTime = Date.now();
  const fpsPlan = computeEffectiveFps({
    compFps: compFps || renderedFps,
    durationSec: durationSec || ((Number(expectedFrames) || 1) / Math.max(1, Number(renderedFps) || 30)),
    fpsMode: sceneConfig.fpsMode,
    customFps: sceneConfig.customFps,
    maxFramesEnabled: sceneConfig.maxFramesEnabled,
    maxFrames: sceneConfig.maxFrames
  });

  const resolved = resolveIntermediateInput({
    tempDir,
    inputMode,
    ext,
    renderedFilePath,
    expectedFrames,
    renderedFps,
    outputFps: fpsPlan.outputFps
  });

  const { dirPath, filePrefix } = resolvePngSequenceDir(outputDir, baseName, conflictStrategy);
  const outputPattern = path.join(dirPath, `${filePrefix}_%05d.png`);

  const built = buildPngExtractArgs({
    inputMode: resolved.mode,
    inputVideoPath: resolved.inputVideoPath,
    inputPattern: resolved.inputPattern,
    startNumber: resolved.startNumber,
    inputFps: renderedFps,
    outputFps: fpsPlan.outputFps,
    sourceWidth,
    sourceHeight,
    scaleMode: sceneConfig.scaleMode,
    scaleMultiplier: sceneConfig.scaleMultiplier,
    customWidth: sceneConfig.customWidth,
    customHeight: sceneConfig.customHeight,
    startNumberOut: 0,
    outputPattern
  });

  await runFFmpegWithProgress(
    ffmpegPath,
    built.args,
    resolved.estOutFrames,
    (pct, curFrame) => {
      if (typeof onProgress === 'function') {
        onProgress(pct, curFrame);
      }
    },
    cancelToken
  );

  const writtenFiles = listPngFramesInDir(dirPath, filePrefix);
  let totalBytes = 0;
  for (const fname of writtenFiles) {
    try {
      totalBytes += fs.statSync(path.join(dirPath, fname)).size;
    } catch (e) {}
  }

  return {
    sceneId: 'pngseq',
    format: 'pngseq',
    outputPath: dirPath,
    fileName: `${path.basename(dirPath)}/`,
    fileSize: totalBytes,
    elapsedMs: Date.now() - startTime,
    codec: 'png',
    fps: fpsPlan.outputFps,
    frameCount: writtenFiles.length,
    previewDir: dirPath,
    previewFiles: writtenFiles.map((f) => path.join(dirPath, f)),
    geometry: {
      displayW: built.width,
      displayH: built.height,
      videoW: built.width,
      videoH: built.height
    }
  };
}

/**
 * Convert / scale a single full-resolution PNG captured from AE into the requested PNG or static WebP.
 */
async function exportSingleFrameFromPng(params) {
  const {
    capturedPngPath,
    sourceWidth,
    sourceHeight,
    frameIndex,
    outputDir,
    baseName,
    conflictStrategy,
    format,
    scaleMultiplier,
    webpQuality,
    compressEnabled,
    compressTier,
    targetSizeEnabled,
    targetSizeKB,
    extensionRoot,
    pngquantPath,
    forceBuiltinPngQuant,
    ffmpegPath,
    hasLibwebp,
    cwebpPath,
    img2webpPath,
    cancelToken
  } = params;

  const startTime = Date.now();
  const targetFmt = format === 'webp' ? 'webp' : 'png';
  const mult = Math.max(0.1, Math.min(2.0, Number(scaleMultiplier) || 1));
  const dims = computeScaledDimensions({
    sourceWidth,
    sourceHeight,
    scaleMode: 'multiplier',
    scaleMultiplier: mult
  });

  const outputPath = resolveSingleFramePath(outputDir, baseName, frameIndex, targetFmt, conflictStrategy);
  const needsScale = Math.abs(mult - 1) > 0.001;
  let compressionInfo = null;

  if (targetFmt === 'png' && !needsScale) {
    if (compressEnabled) {
      compressionInfo = await pngCompressor.compressPngFile({
        inputPath: capturedPngPath,
        outputPath,
        tier: compressTier || 'balanced',
        targetSizeEnabled: Boolean(targetSizeEnabled),
        targetSizeKB: Number(targetSizeKB) || 100,
        extensionRoot,
        pngquantPath,
        forceBuiltin: Boolean(forceBuiltinPngQuant),
        cancelToken
      });
    } else {
      fs.copyFileSync(capturedPngPath, outputPath);
    }
  } else if (targetFmt === 'png' && needsScale) {
    if (!ffmpegPath) {
      throw new Error('缩放单帧需要 FFmpeg，请先安装或选择 1x 原尺寸导出');
    }
    const scaledDest = compressEnabled
      ? path.join(os.tmpdir(), `ae-sf-scale-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.png`)
      : outputPath;
    try {
      const built = buildSingleFrameFfmpegArgs({
        inputPath: capturedPngPath,
        sourceWidth,
        sourceHeight,
        scaleMode: 'multiplier',
        scaleMultiplier: mult,
        format: 'png',
        outputPath: scaledDest
      });
      await runProcessSimple(ffmpegPath, built.args, {}, cancelToken);
      if (compressEnabled) {
        compressionInfo = await pngCompressor.compressPngFile({
          inputPath: scaledDest,
          outputPath,
          tier: compressTier || 'balanced',
          targetSizeEnabled: Boolean(targetSizeEnabled),
          targetSizeKB: Number(targetSizeKB) || 100,
          extensionRoot,
          pngquantPath,
          forceBuiltin: Boolean(forceBuiltinPngQuant),
          cancelToken
        });
      }
    } finally {
      if (compressEnabled && scaledDest !== outputPath) {
        try { fs.unlinkSync(scaledDest); } catch (e) {}
      }
    }
  } else {
    // Static WebP output
    const q = Math.max(1, Math.min(100, Math.round(Number(webpQuality) || 85)));
    if (ffmpegPath && hasLibwebp) {
      const built = buildSingleFrameFfmpegArgs({
        inputPath: capturedPngPath,
        sourceWidth,
        sourceHeight,
        scaleMode: 'multiplier',
        scaleMultiplier: mult,
        format: 'webp',
        quality: q,
        outputPath
      });
      await runProcessSimple(ffmpegPath, built.args, {}, cancelToken);
    } else if (cwebpPath || img2webpPath) {
      let sourceForWebp = capturedPngPath;
      let tmpScaledPng = '';
      try {
        if (needsScale) {
          if (!ffmpegPath) {
            throw new Error('缩放静态 WebP 需要 FFmpeg，请先安装或选择 1x 原尺寸');
          }
          tmpScaledPng = path.join(os.tmpdir(), `ae-sf-scale-${Date.now()}.png`);
          const scaleBuilt = buildSingleFrameFfmpegArgs({
            inputPath: capturedPngPath,
            sourceWidth,
            sourceHeight,
            scaleMode: 'multiplier',
            scaleMultiplier: mult,
            format: 'png',
            outputPath: tmpScaledPng
          });
          await runProcessSimple(ffmpegPath, scaleBuilt.args, {}, cancelToken);
          sourceForWebp = tmpScaledPng;
        }

        if (cwebpPath) {
          await runProcessSimple(cwebpPath, ['-quiet', '-q', String(q), sourceForWebp, '-o', outputPath], {}, cancelToken);
        } else {
          await runProcessSimple(img2webpPath, ['-lossy', '-q', String(q), sourceForWebp, '-o', outputPath], {}, cancelToken);
        }
      } finally {
        if (tmpScaledPng) {
          try { fs.unlinkSync(tmpScaledPng); } catch (e) {}
        }
      }
    } else {
      throw new Error('当前环境缺少 libwebp / cwebp / img2webp，无法导出静态 WebP，请切换为 PNG 或点击「一键安装 FFmpeg」。');
    }
  }

  const stat = fs.statSync(outputPath);
  return {
    sceneId: 'frame',
    format: targetFmt,
    outputPath,
    fileName: path.basename(outputPath),
    fileSize: stat.size,
    elapsedMs: Date.now() - startTime,
    codec: targetFmt,
    frameIndex: Math.max(0, Math.round(Number(frameIndex) || 0)),
    frameCount: 1,
    compression: compressionInfo ? {
      enabled: true,
      engine: compressionInfo.engine,
      originalSize: compressionInfo.originalSize,
      compressedSize: compressionInfo.compressedSize,
      savedBytes: compressionInfo.savedBytes,
      savedPercent: compressionInfo.savedPercent,
      colors: compressionInfo.colors,
      usedOriginal: compressionInfo.usedOriginal,
      targetSizeControl: compressionInfo.targetSizeControl
    } : null,
    geometry: {
      displayW: dims.width,
      displayH: dims.height,
      videoW: dims.width,
      videoH: dims.height
    }
  };
}

/**
 * Full pipeline for one or more compositions (supports multi-select H5 / KRN / WebP / PNG Sequence
 * reusing a single Straight-Alpha AE render per composition).
 */
async function runExportPipeline(params) {
  const {
    comps,
    projectPath,
    state,
    presets,
    ffmpegPath,
    ffmpegCapabilities,
    renderCompInAE,
    captureFrameInAE,
    onProgress,
    cancelToken
  } = params;

  const caps = ffmpegCapabilities || {};
  const outputDir = resolveOutputDir(state.outputDir, projectPath);
  const targetScenes = Array.isArray(state.selectedScenes) && state.selectedScenes.length > 0
    ? state.selectedScenes.slice()
    : (state.sceneMode === 'both' ? ['h5', 'krn'] : [state.sceneMode || 'h5']);

  const hasFrame = targetScenes.includes('frame');
  const animScenes = targetScenes.filter((id) => id !== 'frame');
  const hasMp4 = animScenes.includes('h5') || animScenes.includes('krn');
  const results = [];
  const totalComps = comps.length;

  for (let cIdx = 0; cIdx < totalComps; cIdx++) {
    if (cancelToken && cancelToken.cancelled) {
      throw new Error('EXPORT_CANCELLED');
    }

    const comp = comps[cIdx];
    const baseName = resolveBaseName(comp.name, state.outputPrefix, totalComps);
    const durationSec = state.timeSpanMode === 'workArea' ? comp.workAreaDuration : comp.duration;

    // Optional fast path: capture current frame (1x full-res transparent PNG) when 'frame' is selected
    if (hasFrame) {
      if (typeof captureFrameInAE !== 'function') {
        throw new Error('当前环境缺少单帧抓取回调');
      }
      const frameTempDir = path.join(
        os.tmpdir(),
        `ae-alpha-frame-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
      );
      fs.mkdirSync(frameTempDir, { recursive: true });
      const rawCapturePath = path.join(frameTempDir, 'raw_frame.png');

      try {
        if (typeof onProgress === 'function') {
          onProgress({
            phase: 'frame-capture',
            compIndex: cIdx,
            totalComps,
            compName: comp.name,
            percent: animScenes.length > 0 ? 15 : 40,
            detail: `正在全分辨率导出当前帧 (${comp.name})...`
          });
        }

        const capRes = await captureFrameInAE({
          compId: comp.id,
          frameMode: 'current',
          timeSpanMode: state.timeSpanMode,
          outputPath: rawCapturePath
        });
        if (!capRes || !capRes.ok) {
          throw new Error((capRes && capRes.error) || 'AE 当前帧抓取失败');
        }

        let sourcePngPath = capRes.outputPath || rawCapturePath;
        if (capRes.strategy === 'renderQueue') {
          if (capRes.inputMode === 'sequence') {
            const seq = scanImageSequence(capRes.tempDir || frameTempDir, capRes.ext || 'png');
            if (seq.count === 0) throw new Error('当前帧渲染未输出有效帧文件');
            sourcePngPath = path.join(
              capRes.tempDir || frameTempDir,
              `frame_${String(seq.startNumber).padStart(seq.digitWidth, '0')}.${capRes.ext || 'png'}`
            );
          } else {
            if (!ffmpegPath) throw new Error('单帧回退模式需要 FFmpeg 提取视频帧');
            const vidPath = findIntermediateVideo(capRes.tempDir || frameTempDir, capRes.renderedFilePath);
            if (!vidPath) throw new Error('未找到当前帧渲染的临时视频文件');
            const extractedRes = await exportSingleFrameFromPng({
              capturedPngPath: vidPath,
              sourceWidth: capRes.width || comp.width,
              sourceHeight: capRes.height || comp.height,
              frameIndex: capRes.frameIndex,
              outputDir: frameTempDir,
              baseName: 'extracted',
              conflictStrategy: 'overwrite',
              format: 'png',
              scaleMultiplier: 1,
              ffmpegPath,
              cancelToken
            });
            sourcePngPath = extractedRes.outputPath;
          }
        }

        const frameCfg = (state.sceneConfigs && state.sceneConfigs.frame) || {};
        if (frameCfg.compressEnabled && typeof onProgress === 'function') {
          onProgress({
            phase: 'frame-capture',
            compIndex: cIdx,
            totalComps,
            compName: comp.name,
            percent: animScenes.length > 0 ? 20 : 75,
            detail: `正在执行 TinyPNG 智能压缩 (${comp.name})...`
          });
        }

        const frameResult = await exportSingleFrameFromPng({
          capturedPngPath: sourcePngPath,
          sourceWidth: capRes.width || comp.width,
          sourceHeight: capRes.height || comp.height,
          frameIndex: capRes.frameIndex != null ? capRes.frameIndex : (comp.currentFrame || 0),
          outputDir,
          baseName,
          conflictStrategy: state.conflictStrategy,
          format: 'png',
          scaleMultiplier: 1,
          compressEnabled: Boolean(frameCfg.compressEnabled),
          compressTier: frameCfg.compressTier || 'balanced',
          targetSizeEnabled: Boolean(frameCfg.targetSizeEnabled),
          targetSizeKB: Number(frameCfg.targetSizeKB) || 100,
          extensionRoot: caps.extensionRoot || '',
          pngquantPath: caps.pngquantPath || '',
          ffmpegPath: ffmpegPath || '',
          cancelToken
        });
        frameResult.compName = comp.name;
        results.push(frameResult);
      } finally {
        cleanupDirSafe(frameTempDir);
      }
    }

    // If only 'frame' was selected, skip the full AE video render queue completely!
    if (animScenes.length === 0) {
      continue;
    }

    // Determine the highest FPS required across all selected animation targets so AE renders only ONCE
    const mp4Fps = computeTargetFps(comp.frameRate, state.fpsMode, state.customFps);
    const requiredFpsList = [];
    if (hasMp4) requiredFpsList.push(mp4Fps);
    if (animScenes.includes('webp') && state.sceneConfigs.webp) {
      requiredFpsList.push(computeEffectiveFps({
        compFps: comp.frameRate,
        durationSec,
        fpsMode: state.sceneConfigs.webp.fpsMode,
        customFps: state.sceneConfigs.webp.customFps,
        maxFramesEnabled: state.sceneConfigs.webp.maxFramesEnabled,
        maxFrames: state.sceneConfigs.webp.maxFrames
      }).outputFps);
    }
    if (animScenes.includes('pngseq') && state.sceneConfigs.pngseq) {
      requiredFpsList.push(computeEffectiveFps({
        compFps: comp.frameRate,
        durationSec,
        fpsMode: state.sceneConfigs.pngseq.fpsMode,
        customFps: state.sceneConfigs.pngseq.customFps,
        maxFramesEnabled: state.sceneConfigs.pngseq.maxFramesEnabled,
        maxFrames: state.sceneConfigs.pngseq.maxFrames
      }).outputFps);
    }

    const aeRenderFps = requiredFpsList.length > 0
      ? Math.max.apply(null, requiredFpsList)
      : mp4Fps;

    const tempDir = path.join(
      os.tmpdir(),
      `ae-alpha-mp4-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    );
    fs.mkdirSync(tempDir, { recursive: true });

    const estFrames = Math.max(1, Math.round(durationSec * aeRenderFps));

    let pollTimer = null;
    let pollTicks = 0;
    try {
      // Phase 1: Render Straight-Alpha intermediate (ProRes 4444 .mov or PNG/TIFF sequence) from AE
      if (typeof onProgress === 'function') {
        onProgress({
          phase: 'ae-render',
          compIndex: cIdx,
          totalComps,
          compName: comp.name,
          percent: 5,
          detail: `正在由 AE 渲染带透明通道素材 (${comp.name})...`
        });
      }

      pollTimer = setInterval(() => {
        pollTicks++;
        try {
          const entries = fs.readdirSync(tempDir);
          const seqFiles = entries.filter((f) => /^frame_\d+\.(png|tif|tiff|tga|exr|psd)$/i.test(f));
          if (seqFiles.length > 0) {
            const pct = Math.min(98, Math.round((seqFiles.length / estFrames) * 100));
            if (typeof onProgress === 'function') {
              onProgress({
                phase: 'ae-render',
                compIndex: cIdx,
                totalComps,
                compName: comp.name,
                percent: pct,
                detail: `AE 渲染序列帧中 (${seqFiles.length} / ~${estFrames} 帧)...`
              });
            }
          } else {
            const vid = entries.find((f) => /\.(mov|avi)$/i.test(f));
            const sizeMB = vid ? (fs.statSync(path.join(tempDir, vid)).size / (1024 * 1024)).toFixed(1) : '0.0';
            const smoothPct = Math.min(92, 10 + Math.round(80 * (1 - Math.exp(-pollTicks / 18))));
            if (typeof onProgress === 'function') {
              onProgress({
                phase: 'ae-render',
                compIndex: cIdx,
                totalComps,
                compName: comp.name,
                percent: smoothPct,
                detail: `AE 渲染无损透明母版中 (已写入 ${sizeMB} MB)...`
              });
            }
          }
        } catch (e) {}
      }, 250);

      const aeRes = await renderCompInAE({
        compId: comp.id,
        tempDir,
        timeSpanMode: state.timeSpanMode,
        targetFps: aeRenderFps,
        includeAudio: Boolean(hasMp4 && state.includeAudio)
      });

      clearInterval(pollTimer);
      pollTimer = null;

      if (!aeRes || !aeRes.ok) {
        if (aeRes && aeRes.cancelled) {
          throw new Error('EXPORT_CANCELLED');
        }
        throw new Error((aeRes && aeRes.error) || 'AE 渲染失败');
      }

      // Phase 2: Encode each selected animation target reusing the single AE intermediate
      for (let sIdx = 0; sIdx < animScenes.length; sIdx++) {
        if (cancelToken && cancelToken.cancelled) {
          throw new Error('EXPORT_CANCELLED');
        }

        const sceneId = animScenes[sIdx];
        const sceneMeta = presets.scenes[sceneId] || { name: sceneId.toUpperCase(), fileSuffix: sceneId };
        const sceneConfig = state.sceneConfigs[sceneId];
        let encoded;

        if (sceneId === 'webp') {
          const outputPath = resolveOutputFilePath(
            outputDir,
            baseName,
            sceneMeta.fileSuffix || '',
            state.conflictStrategy,
            'webp'
          );
          encoded = await encodeIntermediateToWebp({
            ffmpegPath,
            hasLibwebp: Boolean(caps.hasLibwebp),
            img2webpPath: caps.img2webpPath || '',
            tempDir,
            inputMode: aeRes.inputMode || 'sequence',
            ext: aeRes.ext || 'png',
            renderedFilePath: aeRes.renderedFilePath || '',
            expectedFrames: aeRes.expectedFrames || estFrames,
            sourceWidth: aeRes.width || comp.width,
            sourceHeight: aeRes.height || comp.height,
            durationSec: aeRes.duration || durationSec,
            renderedFps: aeRes.renderedFps || aeRenderFps,
            compFps: comp.frameRate,
            outputPath,
            sceneConfig,
            cancelToken,
            onProgress: (pct, detailMsg) => {
              if (typeof onProgress === 'function') {
                onProgress({
                  phase: 'webp-encode',
                  compIndex: cIdx,
                  totalComps,
                  sceneIndex: sIdx,
                  totalScenes: animScenes.length,
                  sceneId,
                  compName: comp.name,
                  percent: pct,
                  detail: detailMsg || `编码 [${sceneMeta.name}] (${pct}%)...`
                });
              }
            }
          });
        } else if (sceneId === 'pngseq') {
          encoded = await encodeIntermediateToPngSequence({
            ffmpegPath,
            tempDir,
            inputMode: aeRes.inputMode || 'sequence',
            ext: aeRes.ext || 'png',
            renderedFilePath: aeRes.renderedFilePath || '',
            expectedFrames: aeRes.expectedFrames || estFrames,
            sourceWidth: aeRes.width || comp.width,
            sourceHeight: aeRes.height || comp.height,
            durationSec: aeRes.duration || durationSec,
            renderedFps: aeRes.renderedFps || aeRenderFps,
            compFps: comp.frameRate,
            outputDir,
            baseName,
            conflictStrategy: state.conflictStrategy,
            sceneConfig,
            cancelToken,
            onProgress: (pct, curFrame) => {
              if (typeof onProgress === 'function') {
                onProgress({
                  phase: 'png-encode',
                  compIndex: cIdx,
                  totalComps,
                  sceneIndex: sIdx,
                  totalScenes: animScenes.length,
                  sceneId,
                  compName: comp.name,
                  percent: pct,
                  detail: `导出 [PNG 序列] (${pct}% · 第 ${curFrame} 帧)...`
                });
              }
            }
          });
        } else {
          const outputPath = resolveOutputFilePath(
            outputDir,
            baseName,
            sceneMeta.fileSuffix || sceneId,
            state.conflictStrategy,
            'mp4'
          );
          encoded = await encodeIntermediateToAlphaMp4({
            ffmpegPath,
            tempDir,
            inputMode: aeRes.inputMode || 'sequence',
            ext: aeRes.ext || 'png',
            renderedFilePath: aeRes.renderedFilePath || '',
            expectedFrames: aeRes.expectedFrames || estFrames,
            sourceWidth: aeRes.width || comp.width,
            sourceHeight: aeRes.height || comp.height,
            renderedFps: aeRes.renderedFps || aeRenderFps,
            outputFps: mp4Fps,
            audioPath: aeRes.audioPath || '',
            outputPath,
            sceneId,
            sceneConfig,
            globalConfig: state,
            cancelToken,
            onProgress: (pct, curFrame) => {
              if (typeof onProgress === 'function') {
                onProgress({
                  phase: 'ffmpeg-encode',
                  compIndex: cIdx,
                  totalComps,
                  sceneIndex: sIdx,
                  totalScenes: animScenes.length,
                  sceneId,
                  compName: comp.name,
                  percent: pct,
                  detail: `FFmpeg 转码 [${sceneMeta.name}] (${pct}% · 第 ${curFrame} 帧)...`
                });
              }
            }
          });
        }

        encoded.compName = comp.name;
        results.push(encoded);
      }
    } finally {
      if (pollTimer) clearInterval(pollTimer);
      cleanupDirSafe(tempDir);
    }
  }

  return { outputDir, results };
}

module.exports = {
  sanitizeFilename,
  resolveBaseName,
  resolveOutputDir,
  resolveOutputFilePath,
  resolvePngSequenceDir,
  resolveSingleFramePath,
  scanImageSequence,
  scanPngSequence,
  findIntermediateVideo,
  computeTargetFps,
  createCancelToken,
  encodeIntermediateToAlphaMp4,
  encodePngSequenceToAlphaMp4: encodeIntermediateToAlphaMp4,
  encodeIntermediateToWebp,
  encodeIntermediateToPngSequence,
  exportSingleFrameFromPng,
  runExportPipeline
};
