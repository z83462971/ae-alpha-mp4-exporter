'use strict';

const assert = require('assert');
const path = require('path');
const builder = require(path.join(__dirname, '..', 'plugin', 'client', 'js', 'ffmpeg-builder.js'));

// 1. Default H5: 750x750, left-rgb-right-alpha, 1:1 alpha, 2px align
{
  const g = builder.computePackingGeometry({
    sourceWidth: 750,
    sourceHeight: 750,
    scalePercent: 100,
    layout: 'left-rgb-right-alpha',
    alphaHalfScale: false,
    pixelAlign: 2
  });
  assert.deepStrictEqual(g.rgbFrame, [0, 0, 750, 750]);
  assert.deepStrictEqual(g.aFrame, [750, 0, 750, 750]);
  assert.strictEqual(g.videoW, 1500);
  assert.strictEqual(g.videoH, 750);
}

// 2. KRN: 750x750, left-rgb-right-alpha, 1/2 alpha scale, 16px align
{
  const g = builder.computePackingGeometry({
    sourceWidth: 750,
    sourceHeight: 750,
    scalePercent: 100,
    layout: 'left-rgb-right-alpha',
    alphaHalfScale: true,
    pixelAlign: 16
  });
  // rgb = 750x750, alpha = makeEven(375)=376 -> rawW = 1126 -> align16 = 1136; rawH = 750 -> align16 = 752
  assert.deepStrictEqual(g.rgbFrame, [0, 0, 750, 750]);
  assert.deepStrictEqual(g.aFrame, [750, 0, 376, 376]);
  assert.strictEqual(g.videoW, 1136);
  assert.strictEqual(g.videoH, 752);
}

// 3. Top-Alpha-Bottom-RGB with 50% scale and odd source dimensions
{
  const g = builder.computePackingGeometry({
    sourceWidth: 301,
    sourceHeight: 501,
    scalePercent: 50,
    layout: 'top-alpha-bottom-rgb',
    alphaHalfScale: false,
    pixelAlign: 4
  });
  // targetW = 150.5 -> makeEven(151) = 152; targetH = 250.5 -> makeEven(251) = 252
  assert.deepStrictEqual(g.aFrame, [0, 0, 152, 252]);
  assert.deepStrictEqual(g.rgbFrame, [0, 252, 152, 252]);
  assert.strictEqual(g.videoW, 152);
  assert.strictEqual(g.videoH, 504);
}

// 4. Custom width proportional scaling
{
  const g = builder.computePackingGeometry({
    sourceWidth: 1080,
    sourceHeight: 1920,
    scaleMode: 'custom',
    customWidth: 540,
    customHeight: '',
    layout: 'left-alpha-right-rgb',
    alphaHalfScale: false,
    pixelAlign: 2
  });
  assert.strictEqual(g.displayW, 540);
  assert.strictEqual(g.displayH, 960);
  assert.deepStrictEqual(g.aFrame, [0, 0, 540, 960]);
  assert.deepStrictEqual(g.rgbFrame, [540, 0, 540, 960]);
}

// 5. Build H.265 args with hvc1 tag, bitrate mode, and audio
{
  const res = builder.buildFfmpegArgs({
    inputPattern: '/tmp/frame_%05d.png',
    startNumber: 60,
    inputFps: 30,
    outputFps: 24,
    sourceWidth: 400,
    sourceHeight: 400,
    scalePercent: 100,
    layout: 'left-rgb-right-alpha',
    alphaHalfScale: true,
    pixelAlign: 16,
    codec: 'h265',
    rateControl: 'bitrate',
    bitrateKbps: 1500,
    encodePreset: 'fast',
    includeAudio: true,
    audioPath: '/tmp/audio.wav',
    outputPath: '/tmp/out_krn.mp4'
  });

  assert.ok(res.args.includes('libx265'));
  assert.ok(res.args.includes('hvc1'));
  assert.ok(res.args.includes('1500k'));
  assert.ok(res.args.includes('-start_number'));
  assert.strictEqual(res.args[res.args.indexOf('-start_number') + 1], '60');
  assert.ok(res.args.includes('-r'));
  assert.strictEqual(res.args[res.args.indexOf('-r') + 1], '24');
  assert.ok(res.args.includes('aac'));
  assert.ok(!res.args.includes('-an'));
}

console.log('✅ test-ffmpeg-builder.js: All assertions passed!');
