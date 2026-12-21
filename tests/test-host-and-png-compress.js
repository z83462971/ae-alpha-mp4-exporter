'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { execFileSync } = require('child_process');

const extRoot = path.join(__dirname, '..', 'plugin');
const clientDir = path.join(extRoot, 'client');

const pngCompressor = require(path.join(clientDir, 'js', 'png-compressor.js'));
const exporter = require(path.join(clientDir, 'js', 'exporter.js'));
const locator = require(path.join(clientDir, 'js', 'ffmpeg-locator.js'));
const configMod = require(path.join(clientDir, 'js', 'config.js'));

function loadHostJsx() {
  const code = fs.readFileSync(path.join(extRoot, 'jsx', 'host.jsx'), 'utf8');
  const sandbox = {
    GetSettingsFormat: { STRING_SETTABLE: 1, NUMBER_SETTABLE: 2 },
    RQItemStatus: { QUEUED: 1, DONE: 2, USER_STOPPED: 3 }
  };
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox);
  return sandbox.AlphaMP4Host;
}

function readPngHeaderInfo(buf) {
  assert.strictEqual(buf.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', 'Invalid PNG signature');
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  const bitDepth = buf[24];
  const colorType = buf[25];
  let hasPLTE = false;
  let hasTRNS = false;
  let offset = 8;
  while (offset + 8 <= buf.length) {
    const len = buf.readUInt32BE(offset);
    const type = buf.toString('ascii', offset + 4, offset + 8);
    if (type === 'PLTE') hasPLTE = true;
    if (type === 'tRNS') hasTRNS = true;
    offset += 12 + len;
  }
  return { width, height, bitDepth, colorType, hasPLTE, hasTRNS };
}

async function main() {
  // ---- 1. host.jsx Chinese & English AE Template Matching & Multi-Candidate Fallback ----
  {
    const host = loadHostJsx();
    assert.ok(host && typeof host.pickBestAlphaTemplate === 'function');
    assert.ok(typeof host.configureAlphaOutputModule === 'function');

    // Exact Chinese AE 2024/2025 template list reported by user screenshot
    const zhTemplates = [
      'AIFF 48kHz',
      'H.264 - 匹配渲染设置 - 15 Mbps',
      'H.264 - 匹配渲染设置 - 40 Mbps',
      'H.264 - 匹配渲染设置 - 5 Mbps',
      'Photoshop',
      '仅 Alpha',
      '使用 Alpha 无损耗',
      '具有 Alpha 的高品质',
      '多机序列',
      '带有 Alpha 的 TIFF 序列',
      '无损',
      '高品质'
    ];

    const pick = host.pickBestAlphaTemplate({ templates: zhTemplates });
    assert.strictEqual(pick.found, true);
    assert.strictEqual(pick.name, '具有 Alpha 的高品质', 'Must prioritize 具有 Alpha 的高品质 over 使用 Alpha 无损耗');
    assert.deepStrictEqual(Array.from(pick.candidates), [
      '具有 Alpha 的高品质',
      '使用 Alpha 无损耗',
      '带有 Alpha 的 TIFF 序列'
    ]);
    assert.ok(!pick.candidates.includes('仅 Alpha'), 'Must exclude Alpha-only template');

    // Simulate template 1 & 2 throwing errors on applyTemplate -> must auto-fallback to TIFF sequence
    const tried = [];
    const mockOmFallback = {
      templates: zhTemplates,
      applyTemplate(name) {
        tried.push(name);
        if (name !== '带有 Alpha 的 TIFF 序列') {
          throw new Error('Legacy codec unavailable');
        }
      },
      setSettings() {},
      getSettings() {
        return { '格式': 'TIFF 序列' };
      }
    };
    const cfgFallback = host.configureAlphaOutputModule(mockOmFallback, false);
    assert.strictEqual(cfgFallback.ok, true);
    assert.strictEqual(cfgFallback.templateName, '带有 Alpha 的 TIFF 序列');
    assert.strictEqual(cfgFallback.mode, 'sequence');
    assert.strictEqual(cfgFallback.ext, 'tif');
    assert.deepStrictEqual(tried, ['具有 Alpha 的高品质', '使用 Alpha 无损耗', '带有 Alpha 的 TIFF 序列']);

    // Simulate all templates & setSettings failing -> must surface detailed errors instead of swallowing them
    const mockOmFail = {
      templates: zhTemplates,
      applyTemplate(name) {
        throw new Error('Failed ' + name);
      },
      setSettings() {
        throw new Error('Unsupported format');
      },
      getSettings() {
        return {};
      }
    };
    const cfgFail = host.configureAlphaOutputModule(mockOmFail, false);
    assert.strictEqual(cfgFail.ok, false);
    assert.strictEqual(cfgFail.errors.length, 3);
    assert.ok(cfgFail.errors[0].includes('具有 Alpha 的高品质'));
    console.log('✅ host.jsx Chinese template priority & multi-candidate fallback tests passed!');
  }

  // ---- 2. TIFF / TIF extension cross-compatibility in scanImageSequence ----
  {
    const tmpTiff = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-tiff-scan-'));
    try {
      fs.writeFileSync(path.join(tmpTiff, 'frame_00000.tiff'), 'a');
      fs.writeFileSync(path.join(tmpTiff, 'frame_00001.tiff'), 'b');
      const scanned = exporter.scanImageSequence(tmpTiff, 'tif');
      assert.strictEqual(scanned.count, 2);
      assert.ok(scanned.inputPattern.endsWith('.tiff'));
    } finally {
      fs.rmSync(tmpTiff, { recursive: true, force: true });
    }
  }

  // ---- 3. DOM ID consistency check (index.html vs main.js) ----
  {
    const html = fs.readFileSync(path.join(clientDir, 'index.html'), 'utf8');
    const mainJs = fs.readFileSync(path.join(clientDir, 'js', 'main.js'), 'utf8');
    const htmlIds = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
    const jsIds = [...mainJs.matchAll(/\$\('([^']+)'\)/g)].map((m) => m[1]);
    const missing = [...new Set(jsIds.filter((id) => !htmlIds.has(id)))];
    assert.deepStrictEqual(missing, [], `Missing DOM IDs in index.html: ${missing.join(', ')}`);
    console.log('✅ index.html <-> main.js DOM ID integrity verified!');
  }

  // ---- 4. WebGL Preview URL encoding safety (#, %, ?, spaces, Windows drive) ----
  {
    const previewCode = fs.readFileSync(path.join(clientDir, 'js', 'webgl-preview.js'), 'utf8');
    let capturedSrc = '';
    const fakeVideo = {
      set src(v) { capturedSrc = v; },
      get src() { return capturedSrc; },
      load() {},
      pause() {},
      removeAttribute() {},
      play() { return Promise.resolve(); }
    };
    const fakeCanvas = { getContext() { return null; } };
    const sandbox = {
      window: {},
      requestAnimationFrame: () => 1,
      cancelAnimationFrame: () => {}
    };
    vm.createContext(sandbox);
    vm.runInContext(previewCode, sandbox);
    const inst = new sandbox.window.AlphaMp4WebGLPreview(fakeCanvas, fakeVideo, () => {});
    inst.load('/Users/demo/动效 #1 50%/test?v=2.mp4', { displayW: 100, displayH: 100, videoW: 200, videoH: 100, rgbFrame: [0, 0, 100, 100], aFrame: [100, 0, 100, 100] });
    assert.ok(capturedSrc.includes('%231'), `Expected # to be encoded as %23, got: ${capturedSrc}`);
    assert.ok(capturedSrc.includes('50%25'), `Expected % to be encoded as %25, got: ${capturedSrc}`);
    assert.ok(capturedSrc.includes('test%3Fv%3D2.mp4'), `Expected ? in filename to be encoded, got: ${capturedSrc}`);
    inst.stop();
    console.log('✅ webgl-preview.js safe file URL encoding (#, %, ?) verified!');
  }

  // ---- 5. Dual-Engine TinyPNG Compression Tests (pngquant + Built-in Pure JS) ----
  const ff = await locator.locateFFmpeg({ extensionRoot: extRoot });
  if (!ff.found) {
    console.log('⚠️  Skipping real PNG compression image tests: ffmpeg not found.');
    return;
  }

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-tinypng-test-'));
  try {
    // Generate realistic 576x576 RGBA PNG with smooth alpha feathering ring
    const srcPng = path.join(workDir, 'feather_rgba.png');
    execFileSync(ff.path, [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi',
      '-i', 'testsrc2=s=576x576:d=0.1,format=rgba,geq=r=\'r(X,Y)\':g=\'g(X,Y)\':b=\'b(X,Y)\':a=\'if(lt(hypot(X-288,Y-288),250),255*max(0,min(1,(250-hypot(X-288,Y-288))/40)),0)\'',
      '-frames:v', '1',
      srcPng
    ]);
    const origSize = fs.statSync(srcPng).size;
    assert.ok(origSize > 50000, `Expected non-trivial test PNG, got ${origSize}B`);

    // 5A. Built-in pure JS engine (works offline without pngquant)
    const builtinOut = path.join(workDir, 'out_builtin.png');
    const builtinRes = await pngCompressor.compressPngFile({
      inputPath: srcPng,
      outputPath: builtinOut,
      tier: 'balanced',
      forceBuiltin: true
    });
    assert.strictEqual(builtinRes.engine, 'builtin-quant');
    assert.ok(builtinRes.savedPercent >= 55, `Expected >=55% reduction, got ${builtinRes.savedPercent}%`);
    const builtinHdr = readPngHeaderInfo(fs.readFileSync(builtinOut));
    assert.strictEqual(builtinHdr.width, 576);
    assert.strictEqual(builtinHdr.height, 576);
    assert.strictEqual(builtinHdr.colorType, 3, 'Must output indexed PNG-8');
    assert.strictEqual(builtinHdr.hasPLTE, true);
    assert.strictEqual(builtinHdr.hasTRNS, true, 'Must include 8-bit Alpha tRNS chunk');

    // Verify smooth semi-transparent feathering is preserved (not crushed to 1-bit binary alpha)
    const decBuiltin = pngCompressor.decodePngToRgba(fs.readFileSync(builtinOut));
    let semiAlphaCount = 0;
    for (let i = 3; i < decBuiltin.rgba.length; i += 4) {
      if (decBuiltin.rgba[i] > 10 && decBuiltin.rgba[i] < 245) semiAlphaCount++;
    }
    assert.ok(semiAlphaCount > 10000, `Expected preserved semi-transparent pixels, got ${semiAlphaCount}`);
    console.log(`✅ Built-in JS TinyPNG engine verified: ${origSize}B -> ${builtinRes.compressedSize}B (-${builtinRes.savedPercent}%, ${semiAlphaCount} feathered pixels)`);

    // 5B. Target size cap control with built-in engine (force <= 18 KB)
    const targetOut = path.join(workDir, 'out_target_18kb.png');
    const targetRes = await pngCompressor.compressPngFile({
      inputPath: srcPng,
      outputPath: targetOut,
      tier: 'high',
      targetSizeEnabled: true,
      targetSizeKB: 18,
      forceBuiltin: true
    });
    assert.strictEqual(targetRes.targetSizeControl.enabled, true);
    assert.strictEqual(targetRes.targetSizeControl.met, true, `Expected <= 18KB, got ${targetRes.compressedSize}B`);
    assert.ok(targetRes.compressedSize <= 18 * 1024);
    console.log(`✅ Built-in JS Target Size Control verified: target ≤18KB -> ${(targetRes.compressedSize / 1024).toFixed(1)}KB (${targetRes.colors} colors, ${targetRes.attempts} trials)`);

    // 5C. pngquant engine (if installed on machine)
    const pq = pngCompressor.locatePngquant({ extensionRoot: extRoot });
    if (pq.found) {
      const pqOut = path.join(workDir, 'out_pngquant.png');
      const pqRes = await pngCompressor.compressPngFile({
        inputPath: srcPng,
        outputPath: pqOut,
        tier: 'balanced',
        pngquantPath: pq.path
      });
      assert.strictEqual(pqRes.engine, 'pngquant');
      assert.ok(pqRes.savedPercent >= 60, `Expected >=60% pngquant reduction, got ${pqRes.savedPercent}%`);
      const pqHdr = readPngHeaderInfo(fs.readFileSync(pqOut));
      assert.strictEqual(pqHdr.colorType, 3);
      assert.strictEqual(pqHdr.hasTRNS, true);
      console.log(`✅ pngquant engine verified: ${origSize}B -> ${pqRes.compressedSize}B (-${pqRes.savedPercent}%)`);
    }

    // 5D. End-to-end exporter.runExportPipeline with Current Frame + TinyPNG compression enabled
    const presets = configMod.loadScenePresets(clientDir);
    const state = configMod.createDefaultState(presets);
    state.selectedScenes = ['frame'];
    state.outputPrefix = 'cover_tiny';
    state.outputDir = path.join(workDir, 'pipe_out');
    state.sceneConfigs.frame.compressEnabled = true;
    state.sceneConfigs.frame.compressTier = 'balanced';
    state.sceneConfigs.frame.targetSizeEnabled = true;
    state.sceneConfigs.frame.targetSizeKB = 30;

    const pipeRes = await exporter.runExportPipeline({
      comps: [{ id: 1, name: 'Comp', width: 576, height: 576, frameRate: 25, duration: 2, currentFrame: 8, workAreaStart: 0, workAreaDuration: 2, hasAudio: false }],
      projectPath: '',
      state,
      presets,
      ffmpegPath: '',
      ffmpegCapabilities: { extensionRoot: extRoot },
      captureFrameInAE: async (opts) => {
        fs.copyFileSync(srcPng, opts.outputPath);
        return { ok: true, strategy: 'saveFrameToPng', outputPath: opts.outputPath, width: 576, height: 576, frameIndex: 8 };
      }
    });

    assert.strictEqual(pipeRes.results.length, 1);
    const fr = pipeRes.results[0];
    assert.strictEqual(fr.fileName, 'cover_tiny_f00008.png');
    assert.ok(fr.compression && fr.compression.enabled);
    assert.ok(fr.compression.savedPercent >= 55);
    assert.strictEqual(fr.compression.targetSizeControl.met, true);
    assert.ok(fr.fileSize <= 30 * 1024);
    console.log(`✅ E2E Current Frame + TinyPNG Pipeline verified: ${fr.fileName} (${fr.compression.originalSize}B -> ${fr.fileSize}B, -${fr.compression.savedPercent}%)`);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('❌ test-host-and-png-compress.js failed:', err);
  process.exit(1);
});
