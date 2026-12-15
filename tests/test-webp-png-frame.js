'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const extRoot = path.join(__dirname, '..', 'plugin');
const clientDir = path.join(extRoot, 'client');
const configMod = require(path.join(clientDir, 'js', 'config.js'));
const builder = require(path.join(clientDir, 'js', 'ffmpeg-builder.js'));
const locator = require(path.join(clientDir, 'js', 'ffmpeg-locator.js'));
const exporter = require(path.join(clientDir, 'js', 'exporter.js'));

function assertValidWebpFile(filePath) {
  assert.ok(fs.existsSync(filePath), `WebP file should exist: ${filePath}`);
  const buf = fs.readFileSync(filePath);
  assert.ok(buf.length > 20, `WebP file too small: ${buf.length}`);
  assert.strictEqual(buf.slice(0, 4).toString('ascii'), 'RIFF', 'WebP must start with RIFF');
  assert.strictEqual(buf.slice(8, 12).toString('ascii'), 'WEBP', 'WebP must have WEBP FourCC');
  return buf;
}

function assertValidPngFile(filePath) {
  assert.ok(fs.existsSync(filePath), `PNG file should exist: ${filePath}`);
  const buf = fs.readFileSync(filePath);
  assert.ok(buf.length > 24, `PNG file too small: ${buf.length}`);
  assert.strictEqual(buf.slice(0, 8).toString('hex'), '89504e470d0a1a0a', 'PNG signature mismatch');
  // IHDR width & height at offsets 16..24
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  const colorType = buf[25]; // 6 = RGBA
  return { size: buf.length, width, height, colorType };
}

async function main() {
  const presets = configMod.loadScenePresets(clientDir);

  // ---- 1. Config & Legacy Migration Tests ----
  {
    assert.deepStrictEqual(configMod.normalizeSelectedScenes(null, 'both'), ['h5', 'krn']);
    assert.deepStrictEqual(configMod.normalizeSelectedScenes(null, 'krn'), ['krn']);
    assert.deepStrictEqual(configMod.normalizeSelectedScenes(['pngseq', 'frame', 'webp', 'h5']), ['h5', 'webp', 'pngseq', 'frame']);
    assert.deepStrictEqual(configMod.normalizeSelectedScenes(null, 'frame'), ['frame']);
    assert.deepStrictEqual(configMod.normalizeSelectedScenes([]), ['h5']);

    const defState = configMod.createDefaultState(presets);
    assert.deepStrictEqual(defState.selectedScenes, ['h5']);
    assert.strictEqual(defState.outputPrefix, '');
    assert.strictEqual(defState.singleFrame.frameMode, 'current');
    assert.strictEqual(defState.singleFrame.format, 'png');
    assert.strictEqual(defState.sceneConfigs.webp.quality, 75);
    assert.strictEqual(defState.sceneConfigs.webp.targetSizeKB, 500);
    assert.strictEqual(defState.sceneConfigs.pngseq.scaleMultiplier, 1);

    // Local JSON file persistence round-trip (and transient outputPrefix reset)
    const persistTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-settings-test-'));
    try {
      const settingsPath = path.join(persistTmp, 'settings.json');
      const custom = configMod.createDefaultState(presets);
      custom.selectedScenes = ['h5', 'webp', 'frame'];
      custom.outputDir = '/tmp/my-exports';
      custom.outputPrefix = 'one_off_comp_name';
      custom.sceneConfigs.webp.quality = 62;
      custom.sceneConfigs.webp.targetSizeEnabled = true;
      custom.sceneConfigs.webp.targetSizeKB = 300;
      custom.sceneConfigs.pngseq.scaleMultiplier = 0.5;

      configMod.saveState(custom, { settingsFilePath: settingsPath });
      assert.ok(fs.existsSync(settingsPath), 'settings.json should be written to disk');

      const reloaded = configMod.loadSavedState(presets, { settingsFilePath: settingsPath });
      assert.deepStrictEqual(reloaded.selectedScenes, ['h5', 'webp', 'frame']);
      assert.strictEqual(reloaded.outputDir, '/tmp/my-exports');
      assert.strictEqual(reloaded.outputPrefix, '', 'outputPrefix should reset to empty on reload');
      assert.strictEqual(reloaded.sceneConfigs.webp.quality, 62);
      assert.strictEqual(reloaded.sceneConfigs.webp.targetSizeEnabled, true);
      assert.strictEqual(reloaded.sceneConfigs.webp.targetSizeKB, 300);
      assert.strictEqual(reloaded.sceneConfigs.pngseq.scaleMultiplier, 0.5);
    } finally {
      fs.rmSync(persistTmp, { recursive: true, force: true });
    }
  }

  // ---- 2. Builder Unit Tests (Scale, FPS Cap, WebP, PNG Extract, img2webp) ----
  {
    const d1 = builder.computeScaledDimensions({
      sourceWidth: 750,
      sourceHeight: 1334,
      scaleMode: 'multiplier',
      scaleMultiplier: 0.5
    });
    assert.strictEqual(d1.width, 375);
    assert.strictEqual(d1.height, 667);

    const d2 = builder.computeScaledDimensions({
      sourceWidth: 1000,
      sourceHeight: 500,
      scaleMode: 'custom',
      customWidth: 400,
      customHeight: '',
      extraMultiplier: 0.75
    });
    assert.strictEqual(d2.width, 300);
    assert.strictEqual(d2.height, 150);

    const fCap = builder.computeEffectiveFps({
      compFps: 30,
      durationSec: 4,
      fpsMode: '30',
      maxFramesEnabled: true,
      maxFrames: 60
    });
    assert.strictEqual(fCap.cappedByMaxFrames, true);
    assert.strictEqual(fCap.outputFps, 15);
    assert.strictEqual(fCap.estimatedFrames, 60);

    const webpBuilt = builder.buildWebpFfmpegArgs({
      inputMode: 'sequence',
      inputPattern: '/tmp/frame_%05d.png',
      startNumber: 0,
      inputFps: 30,
      outputFps: 15,
      sourceWidth: 400,
      sourceHeight: 400,
      scaleMode: 'multiplier',
      scaleMultiplier: 0.5,
      quality: 80,
      lossless: false,
      compressionLevel: 5,
      preset: 'drawing',
      loopMode: 'custom',
      loopCount: 3,
      outputPath: '/tmp/out.webp'
    });
    assert.strictEqual(webpBuilt.width, 200);
    assert.strictEqual(webpBuilt.height, 200);
    assert.ok(webpBuilt.args.includes('libwebp_anim'));
    assert.strictEqual(webpBuilt.args[webpBuilt.args.indexOf('-quality') + 1], '80');
    assert.strictEqual(webpBuilt.args[webpBuilt.args.indexOf('-compression_level') + 1], '5');
    assert.strictEqual(webpBuilt.args[webpBuilt.args.indexOf('-preset') + 1], 'drawing');
    assert.strictEqual(webpBuilt.args[webpBuilt.args.indexOf('-loop') + 1], '3');

    const imgBuilt = builder.buildImg2WebpArgs({
      frameFiles: ['f_00000.png', 'f_00001.png'],
      outputFps: 20,
      lossless: false,
      quality: 70,
      compressionLevel: 4,
      loopMode: 'once',
      outputPath: '/tmp/out.webp'
    });
    assert.strictEqual(imgBuilt.frameDelayMs, 50);
    assert.ok(imgBuilt.args.includes('-lossy'));
    assert.strictEqual(imgBuilt.args[imgBuilt.args.indexOf('-loop') + 1], '1');
    assert.strictEqual(imgBuilt.args[imgBuilt.args.indexOf('-d') + 1], '50');
  }

  // ---- 3. Filename & Folder Resolution Tests ----
  {
    assert.strictEqual(exporter.resolveBaseName('Gift Comp', '', 1), 'Gift_Comp');
    assert.strictEqual(exporter.resolveBaseName('Gift Comp', 'hero_fx', 1), 'hero_fx');
    assert.strictEqual(exporter.resolveBaseName('Gift Comp', 'hero_fx', 3), 'hero_fx_Gift_Comp');

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-naming-test-'));
    try {
      const p1 = exporter.resolveOutputFilePath(tmpDir, 'hero_fx', '', 'increment', 'webp');
      assert.strictEqual(path.basename(p1), 'hero_fx.webp');
      fs.writeFileSync(p1, 'x');
      const p2 = exporter.resolveOutputFilePath(tmpDir, 'hero_fx', '', 'increment', 'webp');
      assert.strictEqual(path.basename(p2), 'hero_fx_1.webp');

      const seq1 = exporter.resolvePngSequenceDir(tmpDir, 'hero_fx', 'increment');
      assert.strictEqual(path.basename(seq1.dirPath), 'hero_fx_png');
      assert.strictEqual(seq1.filePrefix, 'hero_fx');
      const seq2 = exporter.resolvePngSequenceDir(tmpDir, 'hero_fx', 'increment');
      assert.strictEqual(path.basename(seq2.dirPath), 'hero_fx_png_1');

      const sf1 = exporter.resolveSingleFramePath(tmpDir, 'hero_fx', 15, 'png', 'increment');
      assert.strictEqual(path.basename(sf1), 'hero_fx_f00015.png');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  console.log('✅ Unit tests for config, WebP/PNG/frame builders, and naming passed!');

  // ---- 4. Real E2E Integration Tests (WebP, Target Size Control, PNG Sequence, Single Frame, Multi-Format Pipeline) ----
  const ff = await locator.locateFFmpeg({ extensionRoot: extRoot });
  if (!ff.found) {
    console.log('⚠️  Skipping E2E WebP/PNG/Frame tests: ffmpeg not found.');
    return;
  }
  console.log(`Found FFmpeg: ${ff.path} (libwebp=${ff.hasLibwebp}, img2webp=${ff.hasImg2webp}, cwebp=${ff.hasCwebp})`);

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-webp-png-e2e-'));
  const seqDir = path.join(workDir, 'ae_intermediate');
  const outDir = path.join(workDir, 'out');
  fs.mkdirSync(seqDir, { recursive: true });
  fs.mkdirSync(outDir, { recursive: true });

  try {
    // Generate 24 textured RGBA PNG frames (360x360 @ 24fps, 1.0s) with alpha circle + noise so compression is realistic
    execFileSync(ff.path, [
      '-y',
      '-hide_banner',
      '-loglevel', 'error',
      '-f', 'lavfi',
      '-i', 'testsrc2=size=360x360:rate=24:duration=1.0,format=rgba,geq=r=\'r(X,Y)\':g=\'g(X,Y)\':b=\'b(X,Y)\':a=\'if(lt(hypot(X-180,Y-180),150),255,0)\'',
      '-start_number', '0',
      path.join(seqDir, 'frame_%05d.png')
    ]);

    const scanned = exporter.scanPngSequence(seqDir);
    assert.strictEqual(scanned.count, 24);

    // 4A. PNG Sequence export with custom prefix + 0.5x scale + 12fps
    const pngRes = await exporter.encodeIntermediateToPngSequence({
      ffmpegPath: ff.path,
      tempDir: seqDir,
      inputMode: 'sequence',
      ext: 'png',
      expectedFrames: 24,
      sourceWidth: 360,
      sourceHeight: 360,
      durationSec: 1.0,
      renderedFps: 24,
      compFps: 24,
      outputDir: outDir,
      baseName: 'hero_fx',
      conflictStrategy: 'increment',
      sceneConfig: {
        fpsMode: '12',
        customFps: 12,
        maxFramesEnabled: false,
        maxFrames: 60,
        scaleMode: 'multiplier',
        scaleMultiplier: 0.5,
        customWidth: '',
        customHeight: ''
      }
    });

    assert.strictEqual(path.basename(pngRes.outputPath), 'hero_fx_png');
    assert.strictEqual(pngRes.frameCount, 12);
    assert.strictEqual(pngRes.geometry.displayW, 180);
    assert.strictEqual(pngRes.geometry.displayH, 180);
    const firstPngPath = path.join(pngRes.outputPath, 'hero_fx_00000.png');
    const pngInfo = assertValidPngFile(firstPngPath);
    assert.strictEqual(pngInfo.width, 180);
    assert.strictEqual(pngInfo.height, 180);
    assert.strictEqual(pngInfo.colorType, 6, 'PNG sequence must preserve 32-bit RGBA');
    console.log(`✅ E2E PNG Sequence verified: ${pngRes.fileName} (${pngRes.frameCount} frames, 180x180 RGBA, ${pngRes.fileSize} bytes)`);

    // 4B. Single Frame export (1x PNG, 0.5x PNG, and 0.5x WebP)
    const sampleFramePng = path.join(seqDir, 'frame_00010.png');
    const sf1x = await exporter.exportSingleFrameFromPng({
      capturedPngPath: sampleFramePng,
      sourceWidth: 360,
      sourceHeight: 360,
      frameIndex: 10,
      outputDir: outDir,
      baseName: 'hero_fx',
      conflictStrategy: 'increment',
      format: 'png',
      scaleMultiplier: 1,
      ffmpegPath: '' // Verify 1x PNG does not even require FFmpeg!
    });
    assert.strictEqual(sf1x.fileName, 'hero_fx_f00010.png');
    assert.strictEqual(assertValidPngFile(sf1x.outputPath).width, 360);

    const sfHalfPng = await exporter.exportSingleFrameFromPng({
      capturedPngPath: sampleFramePng,
      sourceWidth: 360,
      sourceHeight: 360,
      frameIndex: 10,
      outputDir: outDir,
      baseName: 'hero_fx_half',
      conflictStrategy: 'increment',
      format: 'png',
      scaleMultiplier: 0.5,
      ffmpegPath: ff.path
    });
    assert.strictEqual(assertValidPngFile(sfHalfPng.outputPath).width, 180);

    if (ff.canExportWebp || ff.hasCwebp) {
      const sfWebp = await exporter.exportSingleFrameFromPng({
        capturedPngPath: sampleFramePng,
        sourceWidth: 360,
        sourceHeight: 360,
        frameIndex: 10,
        outputDir: outDir,
        baseName: 'hero_fx',
        conflictStrategy: 'increment',
        format: 'webp',
        scaleMultiplier: 0.5,
        webpQuality: 80,
        ffmpegPath: ff.path,
        hasLibwebp: ff.hasLibwebp,
        cwebpPath: ff.cwebpPath,
        img2webpPath: ff.img2webpPath
      });
      assert.strictEqual(sfWebp.fileName, 'hero_fx_f00010.webp');
      assertValidWebpFile(sfWebp.outputPath);
      console.log(`✅ E2E Single Frame verified: 1x PNG (${sf1x.fileSize}B), 0.5x PNG (${sfHalfPng.fileSize}B), 0.5x WebP (${sfWebp.fileSize}B)`);
    }

    if (ff.canExportWebp) {
      // 4C. Direct Animated WebP export (lossy, 0.5x, 12fps)
      const webpDirectPath = path.join(outDir, 'direct.webp');
      const webpDirect = await exporter.encodeIntermediateToWebp({
        ffmpegPath: ff.path,
        hasLibwebp: ff.hasLibwebp,
        img2webpPath: ff.img2webpPath,
        tempDir: seqDir,
        inputMode: 'sequence',
        ext: 'png',
        expectedFrames: 24,
        sourceWidth: 360,
        sourceHeight: 360,
        durationSec: 1.0,
        renderedFps: 24,
        compFps: 24,
        outputPath: webpDirectPath,
        sceneConfig: Object.assign({}, presets.scenes.webp.defaults, {
          fpsMode: '12',
          scaleMode: 'multiplier',
          scaleMultiplier: 0.5,
          quality: 80,
          lossless: false,
          targetSizeEnabled: false
        })
      });
      assertValidWebpFile(webpDirectPath);
      assert.strictEqual(webpDirect.geometry.displayW, 180);
      assert.strictEqual(webpDirect.frameCount, 12);
      console.log(`✅ E2E Direct Animated WebP verified (${webpDirect.engine}): ${webpDirect.fileSize} bytes, 180x180, 12 frames`);

      // 4D. Measure high-quality full-res size first, then test Stage 1 binary search & Stage 2 auto-degrade fallback!
      const webpBaselinePath = path.join(outDir, 'baseline_q95.webp');
      const baseline = await exporter.encodeIntermediateToWebp({
        ffmpegPath: ff.path,
        hasLibwebp: ff.hasLibwebp,
        img2webpPath: ff.img2webpPath,
        tempDir: seqDir,
        inputMode: 'sequence',
        ext: 'png',
        expectedFrames: 24,
        sourceWidth: 360,
        sourceHeight: 360,
        durationSec: 1.0,
        renderedFps: 24,
        compFps: 24,
        outputPath: webpBaselinePath,
        sceneConfig: Object.assign({}, presets.scenes.webp.defaults, {
          fpsMode: '24',
          scaleMode: 'multiplier',
          scaleMultiplier: 1,
          quality: 95,
          targetSizeEnabled: false
        })
      });

      // Stage 1 binary search: pick target around 65% of baseline size (achievable by lowering Q without shrinking resolution)
      const stage1TargetKB = Math.max(15, Math.round((baseline.fileSize * 0.65) / 1024));
      const webpStage1Path = path.join(outDir, 'size_stage1.webp');
      const stage1Res = await exporter.encodeIntermediateToWebp({
        ffmpegPath: ff.path,
        hasLibwebp: ff.hasLibwebp,
        img2webpPath: ff.img2webpPath,
        tempDir: seqDir,
        inputMode: 'sequence',
        ext: 'png',
        expectedFrames: 24,
        sourceWidth: 360,
        sourceHeight: 360,
        durationSec: 1.0,
        renderedFps: 24,
        compFps: 24,
        outputPath: webpStage1Path,
        sceneConfig: Object.assign({}, presets.scenes.webp.defaults, {
          fpsMode: '24',
          scaleMode: 'multiplier',
          scaleMultiplier: 1,
          quality: 95,
          minQuality: 15,
          targetSizeEnabled: true,
          targetSizeKB: stage1TargetKB,
          autoDegradeFallback: false
        })
      });
      assertValidWebpFile(webpStage1Path);
      assert.strictEqual(stage1Res.targetSizeControl.enabled, true);
      assert.strictEqual(stage1Res.targetSizeControl.met, true, `Expected stage1 <= ${stage1TargetKB}KB, got ${stage1Res.fileSize}B`);
      assert.ok(stage1Res.fileSize <= stage1TargetKB * 1024);
      assert.strictEqual(stage1Res.targetSizeControl.degraded, false);
      assert.strictEqual(stage1Res.geometry.displayW, 360);
      console.log(`✅ E2E WebP Target Size Stage 1 verified: baseline ${(baseline.fileSize / 1024).toFixed(1)}KB -> target ≤${stage1TargetKB}KB -> actual ${(stage1Res.fileSize / 1024).toFixed(1)}KB (Q=${stage1Res.quality}, ${stage1Res.targetSizeControl.attempts} trials)`);

      // Stage 2 auto-degrade fallback: force minQuality=85 and set target to 45% of baseline so quality alone cannot fit
      const stage2TargetKB = Math.max(15, Math.round((baseline.fileSize * 0.45) / 1024));
      const webpStage2Path = path.join(outDir, 'size_stage2_fallback.webp');
      const stage2Res = await exporter.encodeIntermediateToWebp({
        ffmpegPath: ff.path,
        hasLibwebp: ff.hasLibwebp,
        img2webpPath: ff.img2webpPath,
        tempDir: seqDir,
        inputMode: 'sequence',
        ext: 'png',
        expectedFrames: 24,
        sourceWidth: 360,
        sourceHeight: 360,
        durationSec: 1.0,
        renderedFps: 24,
        compFps: 24,
        outputPath: webpStage2Path,
        sceneConfig: Object.assign({}, presets.scenes.webp.defaults, {
          fpsMode: '24',
          scaleMode: 'multiplier',
          scaleMultiplier: 1,
          quality: 95,
          minQuality: 85,
          targetSizeEnabled: true,
          targetSizeKB: stage2TargetKB,
          autoDegradeFallback: true
        })
      });
      assertValidWebpFile(webpStage2Path);
      assert.strictEqual(stage2Res.targetSizeControl.degraded, true, 'Expected Stage 2 auto-degrade fallback to trigger');
      assert.ok(stage2Res.targetSizeControl.finalScaleFactor < 1, 'Expected scale fallback to run first');
      assert.strictEqual(stage2Res.targetSizeControl.met, true, `Expected stage2 <= ${stage2TargetKB}KB, got ${stage2Res.fileSize}B`);
      console.log(`✅ E2E WebP Target Size Stage 2 Fallback verified: target ≤${stage2TargetKB}KB -> actual ${(stage2Res.fileSize / 1024).toFixed(1)}KB (scale=${stage2Res.targetSizeControl.finalScaleFactor}x, fps=${stage2Res.fps}, Q=${stage2Res.quality})`);

      // 4E. Frame-only runExportPipeline (0 video renders, 0 FFmpeg needed!)
      let frameOnlyRenderCalls = 0;
      let frameOnlyCaptureCalls = 0;
      const frameOnlyDir = path.join(workDir, 'frame_only_out');
      const frameOnlyState = configMod.createDefaultState(presets);
      frameOnlyState.selectedScenes = ['frame'];
      frameOnlyState.outputPrefix = 'cover_only';
      frameOnlyState.outputDir = frameOnlyDir;

      const frameOnlyRes = await exporter.runExportPipeline({
        comps: [{
          id: 1,
          name: 'Original_Comp',
          width: 360,
          height: 360,
          frameRate: 24,
          duration: 1.0,
          currentFrame: 12,
          workAreaStart: 0,
          workAreaDuration: 1.0,
          hasAudio: false
        }],
        projectPath: '',
        state: frameOnlyState,
        presets,
        ffmpegPath: '',
        renderCompInAE: async () => {
          frameOnlyRenderCalls++;
          return { ok: true };
        },
        captureFrameInAE: async (opts) => {
          frameOnlyCaptureCalls++;
          fs.copyFileSync(sampleFramePng, opts.outputPath);
          return {
            ok: true,
            strategy: 'saveFrameToPng',
            outputPath: opts.outputPath,
            width: 360,
            height: 360,
            frameIndex: 12
          };
        }
      });

      assert.strictEqual(frameOnlyRenderCalls, 0, 'Frame-only export must NOT invoke full AE render queue');
      assert.strictEqual(frameOnlyCaptureCalls, 1);
      assert.strictEqual(frameOnlyRes.results.length, 1);
      assert.strictEqual(frameOnlyRes.results[0].fileName, 'cover_only_f00012.png');
      assert.strictEqual(assertValidPngFile(path.join(frameOnlyDir, 'cover_only_f00012.png')).width, 360);
      console.log('✅ E2E Frame-Only Pipeline (0 render queue calls, 0 FFmpeg required) verified!');

      // 4F. Multi-Format runExportPipeline (H5 + WebP + PNG Sequence + Current Frame) reusing ONE AE render!
      let aeRenderCalls = 0;
      let aeFrameCalls = 0;
      const multiOutDir = path.join(workDir, 'multi_out');
      const multiState = configMod.createDefaultState(presets);
      multiState.selectedScenes = ['h5', 'webp', 'pngseq', 'frame'];
      multiState.outputPrefix = 'promo_v2';
      multiState.outputDir = multiOutDir;
      multiState.sceneConfigs.webp.fpsMode = '12';
      multiState.sceneConfigs.webp.scaleMultiplier = 0.5;
      multiState.sceneConfigs.pngseq.fpsMode = '12';
      multiState.sceneConfigs.pngseq.scaleMultiplier = 0.5;

      const pipeRes = await exporter.runExportPipeline({
        comps: [{
          id: 1,
          name: 'Original_Comp',
          width: 360,
          height: 360,
          frameRate: 24,
          duration: 1.0,
          currentFrame: 12,
          workAreaStart: 0,
          workAreaDuration: 1.0,
          hasAudio: false
        }],
        projectPath: '',
        state: multiState,
        presets,
        ffmpegPath: ff.path,
        ffmpegCapabilities: {
          hasLibwebp: ff.hasLibwebp,
          img2webpPath: ff.img2webpPath,
          cwebpPath: ff.cwebpPath
        },
        captureFrameInAE: async (opts) => {
          aeFrameCalls++;
          fs.copyFileSync(sampleFramePng, opts.outputPath);
          return {
            ok: true,
            strategy: 'saveFrameToPng',
            outputPath: opts.outputPath,
            width: 360,
            height: 360,
            frameIndex: 12
          };
        },
        renderCompInAE: async (opts) => {
          aeRenderCalls++;
          // Copy our pre-generated 24-frame sequence into AE tempDir
          for (const f of fs.readdirSync(seqDir)) {
            fs.copyFileSync(path.join(seqDir, f), path.join(opts.tempDir, f));
          }
          return {
            ok: true,
            inputMode: 'sequence',
            ext: 'png',
            expectedFrames: 24,
            width: 360,
            height: 360,
            renderedFps: 24,
            duration: 1.0
          };
        }
      });

      assert.strictEqual(aeRenderCalls, 1, 'Multi-format pipeline must render in AE exactly ONCE!');
      assert.strictEqual(aeFrameCalls, 1, 'Multi-format pipeline with frame must capture current frame once!');
      assert.strictEqual(pipeRes.results.length, 4);
      assert.strictEqual(pipeRes.results[0].fileName, 'promo_v2_f00012.png');
      assert.strictEqual(pipeRes.results[1].fileName, 'promo_v2_h5.mp4');
      assert.strictEqual(pipeRes.results[2].fileName, 'promo_v2.webp');
      assert.strictEqual(pipeRes.results[3].fileName, 'promo_v2_png/');
      assertValidPngFile(path.join(multiOutDir, 'promo_v2_f00012.png'));
      assert.ok(fs.existsSync(path.join(multiOutDir, 'promo_v2_h5.mp4')));
      assertValidWebpFile(path.join(multiOutDir, 'promo_v2.webp'));
      assertValidPngFile(path.join(multiOutDir, 'promo_v2_png', 'promo_v2_00000.png'));
      console.log('✅ E2E Multi-Format Pipeline (H5 + WebP + PNG Seq + Current Frame in 1 AE render) verified!');
    }
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('❌ test-webp-png-frame.js failed:', err);
  process.exit(1);
});
