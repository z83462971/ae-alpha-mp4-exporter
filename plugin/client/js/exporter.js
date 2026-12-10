'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { buildFfmpegArgs } = require('./ffmpeg-builder');
const { buildVapcPayload, injectVapcBox } = require('./vapc-injector');

function sanitizeFilename(name) {
  const cleaned = String(name || 'composition')
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, '_')
    .replace(/\s+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^[._]+|[._]+$/g, '');
  return cleaned || 'composition';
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

function resolveOutputFilePath(outputDir, compName, sceneSuffix, conflictStrategy) {
  const safeBase = `${sanitizeFilename(compName)}_${sceneSuffix}`;
  const firstPath = path.join(outputDir, `${safeBase}.mp4`);
  if (conflictStrategy === 'overwrite' || !fs.existsSync(firstPath)) {
    return firstPath;
  }
  for (let i = 1; i <= 9999; i++) {
    const candidate = path.join(outputDir, `${safeBase}_${i}.mp4`);
    if (!fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return path.join(outputDir, `${safeBase}_${Date.now()}.mp4`);
}

function scanImageSequence(tempDir, ext) {
  const entries = fs.readdirSync(tempDir);
  const matched = [];
  const safeExt = (ext || 'png').replace(/^\./, '');
  const regex = new RegExp(`^frame_(\\d+)\\.${safeExt}$`, 'i');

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

/**
 * Full pipeline for one or more compositions (supports H5, KRN, or Both reusing a single AE render).
 */
async function runExportPipeline(params) {
  const {
    comps,
    projectPath,
    state,
    presets,
    ffmpegPath,
    renderCompInAE,
    onProgress,
    cancelToken
  } = params;

  const outputDir = resolveOutputDir(state.outputDir, projectPath);
  const targetScenes = state.sceneMode === 'both' ? ['h5', 'krn'] : [state.sceneMode];
  const results = [];
  const totalComps = comps.length;

  for (let cIdx = 0; cIdx < totalComps; cIdx++) {
    if (cancelToken && cancelToken.cancelled) {
      throw new Error('EXPORT_CANCELLED');
    }

    const comp = comps[cIdx];
    const targetFps = computeTargetFps(comp.frameRate, state.fpsMode, state.customFps);
    const tempDir = path.join(
      os.tmpdir(),
      `ae-alpha-mp4-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    );
    fs.mkdirSync(tempDir, { recursive: true });

    const durationSec = state.timeSpanMode === 'workArea' ? comp.workAreaDuration : comp.duration;
    const estFrames = Math.max(1, Math.round(durationSec * targetFps));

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
        targetFps,
        includeAudio: state.includeAudio
      });

      clearInterval(pollTimer);
      pollTimer = null;

      if (!aeRes || !aeRes.ok) {
        if (aeRes && aeRes.cancelled) {
          throw new Error('EXPORT_CANCELLED');
        }
        throw new Error((aeRes && aeRes.error) || 'AE 渲染失败');
      }

      // Phase 2: Encode each target scene (reusing single AE render when exporting H5 + KRN!)
      for (let sIdx = 0; sIdx < targetScenes.length; sIdx++) {
        if (cancelToken && cancelToken.cancelled) {
          throw new Error('EXPORT_CANCELLED');
        }

        const sceneId = targetScenes[sIdx];
        const sceneMeta = presets.scenes[sceneId];
        const sceneConfig = state.sceneConfigs[sceneId];
        const outputPath = resolveOutputFilePath(
          outputDir,
          comp.name,
          sceneMeta.fileSuffix || sceneId,
          state.conflictStrategy
        );

        const encoded = await encodeIntermediateToAlphaMp4({
          ffmpegPath,
          tempDir,
          inputMode: aeRes.inputMode || 'sequence',
          ext: aeRes.ext || 'png',
          renderedFilePath: aeRes.renderedFilePath || '',
          expectedFrames: aeRes.expectedFrames || estFrames,
          sourceWidth: aeRes.width || comp.width,
          sourceHeight: aeRes.height || comp.height,
          renderedFps: aeRes.renderedFps || targetFps,
          outputFps: targetFps,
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
                totalScenes: targetScenes.length,
                sceneId,
                compName: comp.name,
                percent: pct,
                detail: `FFmpeg 转码 [${sceneMeta.name}] (${pct}% · 第 ${curFrame} 帧)...`
              });
            }
          }
        });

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
  resolveOutputDir,
  resolveOutputFilePath,
  scanImageSequence,
  scanPngSequence,
  findIntermediateVideo,
  computeTargetFps,
  createCancelToken,
  encodeIntermediateToAlphaMp4,
  encodePngSequenceToAlphaMp4: encodeIntermediateToAlphaMp4,
  runExportPipeline
};
