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

module.exports = {
  VALID_LAYOUTS,
  makeEven,
  alignUp,
  computePackingGeometry,
  buildFfmpegArgs
};
