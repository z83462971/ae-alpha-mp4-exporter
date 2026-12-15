'use strict';

const VALID_LAYOUTS = [
  'left-rgb-right-alpha',
  'left-alpha-right-rgb',
  'top-rgb-bottom-alpha',
  'top-alpha-bottom-rgb'
];

function makeEven(n) {
  const rounded = Math.max(2, Math.round(n));
  return rounded % 2 === 0 ? rounded : rounded + 1;
}

function alignUp(n, alignment) {
  const a = Math.max(2, Number(alignment) || 2);
  const v = Math.max(a, Math.ceil(n));
  return Math.ceil(v / a) * a;
}

/**
 * Compute RGB rect, Alpha rect, and final padded MP4 video dimensions.
 */
function computePackingGeometry(params) {
  const srcW = Math.max(2, Math.round(Number(params.sourceWidth) || 2));
  const srcH = Math.max(2, Math.round(Number(params.sourceHeight) || 2));

  let targetW = srcW;
  let targetH = srcH;

  if (params.scaleMode === 'custom') {
    const cw = Number(params.customWidth) || 0;
    const ch = Number(params.customHeight) || 0;
    if (cw > 0 && ch > 0) {
      targetW = cw;
      targetH = ch;
    } else if (cw > 0) {
      targetW = cw;
      targetH = (srcH * cw) / srcW;
    } else if (ch > 0) {
      targetH = ch;
      targetW = (srcW * ch) / srcH;
    }
  } else {
    const pct = Math.max(10, Math.min(200, Number(params.scalePercent) || 100));
    targetW = (srcW * pct) / 100;
    targetH = (srcH * pct) / 100;
  }

  const rgbW = makeEven(targetW);
  const rgbH = makeEven(targetH);

  const alphaHalfScale = Boolean(params.alphaHalfScale);
  const alphaW = alphaHalfScale ? makeEven(rgbW / 2) : rgbW;
  const alphaH = alphaHalfScale ? makeEven(rgbH / 2) : rgbH;

  const layout = VALID_LAYOUTS.includes(params.layout) ? params.layout : 'left-rgb-right-alpha';
  let rgbFrame;
  let aFrame;
  let rawW;
  let rawH;

  switch (layout) {
    case 'left-alpha-right-rgb':
      aFrame = [0, 0, alphaW, alphaH];
      rgbFrame = [alphaW, 0, rgbW, rgbH];
      rawW = alphaW + rgbW;
      rawH = Math.max(rgbH, alphaH);
      break;
    case 'top-rgb-bottom-alpha':
      rgbFrame = [0, 0, rgbW, rgbH];
      aFrame = [0, rgbH, alphaW, alphaH];
      rawW = Math.max(rgbW, alphaW);
      rawH = rgbH + alphaH;
      break;
    case 'top-alpha-bottom-rgb':
      aFrame = [0, 0, alphaW, alphaH];
      rgbFrame = [0, alphaH, rgbW, rgbH];
      rawW = Math.max(rgbW, alphaW);
      rawH = alphaH + rgbH;
      break;
    case 'left-rgb-right-alpha':
    default:
      rgbFrame = [0, 0, rgbW, rgbH];
      aFrame = [rgbW, 0, alphaW, alphaH];
      rawW = rgbW + alphaW;
      rawH = Math.max(rgbH, alphaH);
      break;
  }

  const pixelAlign = [2, 4, 8, 16].includes(Number(params.pixelAlign))
    ? Number(params.pixelAlign)
    : 2;

  const videoW = alignUp(rawW, pixelAlign);
  const videoH = alignUp(rawH, pixelAlign);

  return {
    layout,
    alphaHalfScale,
    pixelAlign,
    displayW: rgbW,
    displayH: rgbH,
    rgbFrame,
    aFrame,
    rawW,
    rawH,
    videoW,
    videoH
  };
}

/**
 * Build FFmpeg CLI arguments for packing a Straight-Alpha video (.mov ProRes 4444)
 * or image sequence (.png/.tif) into a transparent MP4.
 */
function buildFfmpegArgs(options) {
  const geometry = computePackingGeometry(options);
  const inputMode = options.inputMode === 'video' ? 'video' : 'sequence';
  const inputFps = Math.max(1, Number(options.inputFps) || 30);
  const outputFps = Math.max(1, Number(options.outputFps) || inputFps);
  const startNumber = Math.max(0, Number(options.startNumber) || 0);
  const codec = options.codec === 'h265' ? 'h265' : 'h264';
  const rateControl = options.rateControl === 'bitrate' ? 'bitrate' : 'crf';
  const crf = Math.max(0, Math.min(51, Number(options.crf != null ? options.crf : (codec === 'h265' ? 27 : 23))));
  const bitrateKbps = Math.max(100, Math.round(Number(options.bitrateKbps) || 2000));
  const encodePreset = ['ultrafast', 'superfast', 'veryfast', 'faster', 'fast', 'medium', 'slow', 'slower', 'veryslow'].includes(options.encodePreset)
    ? options.encodePreset
    : 'medium';
  const h264Profile = ['baseline', 'main', 'high'].includes(options.h264Profile)
    ? options.h264Profile
    : 'main';

  const { rgbFrame, aFrame, videoW, videoH } = geometry;
  const rgbW = rgbFrame[2];
  const rgbH = rgbFrame[3];
  const alphaW = aFrame[2];
  const alphaH = aFrame[3];

  // Frame-accurate filtergraph:
  // 1) Convert Straight RGBA (from ProRes 4444 .mov or PNG/TIFF sequence) -> scale -> enforce rgba before split
  // 2) Drop alpha cleanly to rgb24 (preserving straight RGB without dark halo) and pad to final canvas
  // 3) Extract alpha via planar gbrap -> scale to alphaW x alphaH -> rgb24
  // 4) Overlay alpha onto padded canvas in RGB space, then convert once to yuv420p
  const filterParts = [
    `[0:v]format=rgba,scale=${rgbW}:${rgbH}:flags=lanczos,format=rgba,split=2[src_rgb][src_a]`,
    `[src_rgb]format=rgb24,pad=${videoW}:${videoH}:${rgbFrame[0]}:${rgbFrame[1]}:black[canvas]`,
    `[src_a]format=gbrap,alphaextract,scale=${alphaW}:${alphaH}:flags=lanczos,format=rgb24[alpha]`,
    `[canvas][alpha]overlay=x=${aFrame[0]}:y=${aFrame[1]}:format=rgb:eof_action=pass,format=yuv420p[out]`
  ];
  const filterComplex = filterParts.join(';');

  const args = [
    '-y',
    '-hide_banner',
    '-loglevel', 'error',
    '-progress', 'pipe:1',
    '-nostats'
  ];

  if (inputMode === 'video') {
    args.push('-i', options.inputVideoPath);
  } else {
    args.push(
      '-framerate', String(inputFps),
      '-start_number', String(startNumber),
      '-i', options.inputPattern
    );
  }

  const hasSeparateAudio = Boolean(inputMode === 'sequence' && options.includeAudio && options.audioPath);
  if (hasSeparateAudio) {
    args.push('-i', options.audioPath);
  }

  args.push('-filter_complex', filterComplex);
  args.push('-map', '[out]');

  const hasAudio = Boolean(options.includeAudio && (inputMode === 'video' || hasSeparateAudio));
  if (hasSeparateAudio) {
    args.push('-map', '1:a:0', '-c:a', 'aac', '-b:a', '128k', '-shortest');
  } else if (inputMode === 'video' && options.includeAudio) {
    args.push('-map', '0:a:0?', '-c:a', 'aac', '-b:a', '128k');
  } else {
    args.push('-an');
  }

  if (Math.abs(outputFps - inputFps) > 0.001) {
    args.push('-r', String(outputFps));
  }

  if (codec === 'h265') {
    args.push('-c:v', 'libx265');
    args.push('-tag:v', 'hvc1');
    args.push('-preset', encodePreset);
    if (rateControl === 'bitrate') {
      args.push('-b:v', `${bitrateKbps}k`, '-maxrate', `${Math.round(bitrateKbps * 1.5)}k`, '-bufsize', `${bitrateKbps * 2}k`);
    } else {
      args.push('-crf', String(crf));
    }
    args.push('-x265-params', 'log-level=error');
  } else {
    args.push('-c:v', 'libx264');
    args.push('-profile:v', h264Profile);
    args.push('-preset', encodePreset);
    if (rateControl === 'bitrate') {
      args.push('-b:v', `${bitrateKbps}k`, '-maxrate', `${Math.round(bitrateKbps * 1.5)}k`, '-bufsize', `${bitrateKbps * 2}k`);
    } else {
      args.push('-crf', String(crf));
    }
  }

  args.push(
    '-pix_fmt', 'yuv420p',
    '-colorspace', 'bt709',
    '-color_primaries', 'bt709',
    '-color_trc', 'bt709',
    '-movflags', '+faststart',
    options.outputPath
  );

  return {
    args,
    geometry,
    codec,
    rateControl,
    crf,
    bitrateKbps,
    inputFps,
    outputFps,
    hasAudio
  };
}

const VALID_WEBP_PRESETS = ['default', 'picture', 'drawing', 'icon', 'text', 'photo', 'none'];

/**
 * Compute target integer pixel dimensions for WebP / PNG sequence / Single Frame
 * supporting multiplier (0.1x-2.0x), percentage, custom W/H, and an extra fallback multiplier.
 */
function computeScaledDimensions(params) {
  const srcW = Math.max(1, Math.round(Number(params.sourceWidth) || 1));
  const srcH = Math.max(1, Math.round(Number(params.sourceHeight) || 1));
  const extraMult = Math.max(0.1, Math.min(2.0, Number(params.extraMultiplier) || 1));

  let targetW = srcW;
  let targetH = srcH;

  if (params.scaleMode === 'custom') {
    const cw = Number(params.customWidth) || 0;
    const ch = Number(params.customHeight) || 0;
    if (cw > 0 && ch > 0) {
      targetW = cw;
      targetH = ch;
    } else if (cw > 0) {
      targetW = cw;
      targetH = (srcH * cw) / srcW;
    } else if (ch > 0) {
      targetH = ch;
      targetW = (srcW * ch) / srcH;
    }
  } else if (params.scaleMode === 'percent') {
    const pct = Math.max(10, Math.min(200, Number(params.scalePercent) || 100));
    targetW = (srcW * pct) / 100;
    targetH = (srcH * pct) / 100;
  } else {
    const mult = Math.max(0.1, Math.min(2.0, Number(params.scaleMultiplier) || 1));
    targetW = srcW * mult;
    targetH = srcH * mult;
  }

  targetW = targetW * extraMult;
  targetH = targetH * extraMult;

  const width = Math.max(1, Math.round(targetW));
  const height = Math.max(1, Math.round(targetH));
  const effectiveMultiplier = Number((width / srcW).toFixed(3));

  return { width, height, effectiveMultiplier };
}

/**
 * Compute target FPS for WebP / PNG sequence, optionally capped by maxFrames
 * so total duration stays accurate while evenly downsampling frames.
 */
function computeEffectiveFps(params) {
  const compFps = Math.max(1, Number(params.compFps) || 30);
  const durationSec = Math.max(0, Number(params.durationSec) || 0);

  let baseFps = compFps;
  if (params.fpsMode === 'custom') {
    const v = Number(params.customFps);
    baseFps = v >= 1 && v <= 120 ? v : compFps;
  } else if (params.fpsMode && params.fpsMode !== 'comp') {
    const presetVal = Number(params.fpsMode);
    if (presetVal >= 1 && presetVal <= 120) {
      baseFps = presetVal;
    }
  }

  let outputFps = baseFps;
  let cappedByMaxFrames = false;
  const maxFramesEnabled = Boolean(params.maxFramesEnabled);
  const maxFrames = Math.max(1, Math.round(Number(params.maxFrames) || 60));

  if (maxFramesEnabled && durationSec > 0) {
    const rawEst = Math.max(1, Math.round(durationSec * baseFps));
    if (rawEst > maxFrames) {
      outputFps = Math.max(1, Number((maxFrames / durationSec).toFixed(3)));
      cappedByMaxFrames = true;
    }
  }

  const estimatedFrames = durationSec > 0
    ? Math.max(1, Math.round(durationSec * outputFps))
    : 1;

  return {
    baseFps,
    outputFps,
    estimatedFrames,
    cappedByMaxFrames
  };
}

function resolveLoopCount(loopMode, loopCount) {
  if (loopMode === 'once') return 1;
  if (loopMode === 'custom') {
    return Math.max(0, Math.round(Number(loopCount) || 0));
  }
  return 0; // infinite loop
}

/**
 * Build FFmpeg CLI arguments for native transparent animated WebP (libwebp_anim).
 */
function buildWebpFfmpegArgs(options) {
  const dims = computeScaledDimensions(options);
  const inputMode = options.inputMode === 'video' ? 'video' : 'sequence';
  const inputFps = Math.max(1, Number(options.inputFps) || 30);
  const outputFps = Math.max(1, Number(options.outputFps) || inputFps);
  const startNumber = Math.max(0, Number(options.startNumber) || 0);
  const lossless = Boolean(options.lossless);
  const quality = Math.max(0, Math.min(100, Math.round(Number(options.quality != null ? options.quality : 75))));
  const compressionLevel = Math.max(0, Math.min(6, Math.round(Number(options.compressionLevel != null ? options.compressionLevel : 4))));
  const preset = VALID_WEBP_PRESETS.includes(options.preset) ? options.preset : 'default';
  const loop = resolveLoopCount(options.loopMode, options.loopCount);

  const vfParts = ['format=rgba'];
  if (Math.abs(outputFps - inputFps) > 0.001) {
    vfParts.push(`fps=${outputFps}`);
  }
  vfParts.push(`scale=${dims.width}:${dims.height}:flags=lanczos`);
  vfParts.push('format=rgba');

  const args = [
    '-y',
    '-hide_banner',
    '-loglevel', 'error',
    '-progress', 'pipe:1',
    '-nostats'
  ];

  if (inputMode === 'video') {
    args.push('-i', options.inputVideoPath);
  } else {
    args.push(
      '-framerate', String(inputFps),
      '-start_number', String(startNumber),
      '-i', options.inputPattern
    );
  }

  args.push(
    '-vf', vfParts.join(','),
    '-an',
    '-c:v', 'libwebp_anim',
    '-lossless', lossless ? '1' : '0',
    '-quality', String(quality),
    '-compression_level', String(compressionLevel),
    '-preset', preset,
    '-loop', String(loop),
    '-f', 'webp',
    options.outputPath
  );

  return {
    args,
    width: dims.width,
    height: dims.height,
    effectiveMultiplier: dims.effectiveMultiplier,
    inputFps,
    outputFps,
    lossless,
    quality,
    compressionLevel,
    preset,
    loop
  };
}

/**
 * Build FFmpeg CLI arguments for extracting scaled Straight-Alpha 32-bit RGBA PNG sequence.
 * Used both for direct PNG Sequence export and for img2webp fallback frame extraction.
 */
function buildPngExtractArgs(options) {
  const dims = computeScaledDimensions(options);
  const inputMode = options.inputMode === 'video' ? 'video' : 'sequence';
  const inputFps = Math.max(1, Number(options.inputFps) || 30);
  const outputFps = Math.max(1, Number(options.outputFps) || inputFps);
  const startNumber = Math.max(0, Number(options.startNumber) || 0);
  const startNumberOut = Math.max(0, Math.round(Number(options.startNumberOut) || 0));

  const vfParts = ['format=rgba'];
  if (Math.abs(outputFps - inputFps) > 0.001) {
    vfParts.push(`fps=${outputFps}`);
  }
  vfParts.push(`scale=${dims.width}:${dims.height}:flags=lanczos`);
  vfParts.push('format=rgba');

  const args = [
    '-y',
    '-hide_banner',
    '-loglevel', 'error',
    '-progress', 'pipe:1',
    '-nostats'
  ];

  if (inputMode === 'video') {
    args.push('-i', options.inputVideoPath);
  } else {
    args.push(
      '-framerate', String(inputFps),
      '-start_number', String(startNumber),
      '-i', options.inputPattern
    );
  }

  args.push(
    '-vf', vfParts.join(','),
    '-an',
    '-start_number', String(startNumberOut),
    '-c:v', 'png',
    '-pix_fmt', 'rgba',
    options.outputPattern
  );

  return {
    args,
    width: dims.width,
    height: dims.height,
    effectiveMultiplier: dims.effectiveMultiplier,
    inputFps,
    outputFps,
    startNumberOut
  };
}

/**
 * Build img2webp CLI arguments for encoding a list of PNG frame filenames into animated WebP.
 * Pass relative filenames with cwd set to the frames directory to keep CLI length compact.
 */
function buildImg2WebpArgs(options) {
  const frameFiles = Array.isArray(options.frameFiles) ? options.frameFiles : [];
  const outputFps = Math.max(1, Number(options.outputFps) || 15);
  const frameDelayMs = Math.max(10, Math.round(1000 / outputFps));
  const lossless = Boolean(options.lossless);
  const quality = Math.max(0, Math.min(100, Math.round(Number(options.quality != null ? options.quality : 75))));
  const compressionLevel = Math.max(0, Math.min(6, Math.round(Number(options.compressionLevel != null ? options.compressionLevel : 4))));
  const loop = resolveLoopCount(options.loopMode, options.loopCount);

  const args = [
    '-loop', String(loop),
    '-d', String(frameDelayMs),
    lossless ? '-lossless' : '-lossy',
    '-q', String(quality),
    '-m', String(compressionLevel)
  ];

  for (const f of frameFiles) {
    args.push(f);
  }
  args.push('-o', options.outputPath);

  return {
    args,
    frameDelayMs,
    lossless,
    quality,
    compressionLevel,
    loop
  };
}

/**
 * Build FFmpeg CLI arguments for scaling / converting a single captured PNG frame
 * into scaled PNG or static WebP (when FFmpeg has libwebp).
 */
function buildSingleFrameFfmpegArgs(options) {
  const dims = computeScaledDimensions(options);
  const format = options.format === 'webp' ? 'webp' : 'png';
  const quality = Math.max(1, Math.min(100, Math.round(Number(options.quality != null ? options.quality : 85))));

  const args = [
    '-y',
    '-hide_banner',
    '-loglevel', 'error',
    '-i', options.inputPath,
    '-vf', `format=rgba,scale=${dims.width}:${dims.height}:flags=lanczos,format=rgba`,
    '-frames:v', '1'
  ];

  if (format === 'webp') {
    args.push('-c:v', 'libwebp', '-lossless', '0', '-quality', String(quality), '-f', 'webp', options.outputPath);
  } else {
    args.push('-c:v', 'png', '-pix_fmt', 'rgba', options.outputPath);
  }

  return {
    args,
    width: dims.width,
    height: dims.height,
    format,
    quality
  };
}

module.exports = {
  VALID_LAYOUTS,
  VALID_WEBP_PRESETS,
  makeEven,
  alignUp,
  computePackingGeometry,
  computeScaledDimensions,
  computeEffectiveFps,
  resolveLoopCount,
  buildFfmpegArgs,
  buildWebpFfmpegArgs,
  buildPngExtractArgs,
  buildImg2WebpArgs,
  buildSingleFrameFfmpegArgs
};
