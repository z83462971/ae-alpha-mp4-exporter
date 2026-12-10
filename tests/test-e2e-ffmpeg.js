'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const locator = require(path.join(__dirname, '..', 'plugin', 'client', 'js', 'ffmpeg-locator.js'));
const exporter = require(path.join(__dirname, '..', 'plugin', 'client', 'js', 'exporter.js'));
const vapc = require(path.join(__dirname, '..', 'plugin', 'client', 'js', 'vapc-injector.js'));
const configMod = require(path.join(__dirname, '..', 'plugin', 'client', 'js', 'config.js'));

async function main() {
  const extRoot = path.join(__dirname, '..', 'plugin');
  const clientDir = path.join(extRoot, 'client');
  const presets = configMod.loadScenePresets(clientDir);

  const ff = await locator.locateFFmpeg({ extensionRoot: extRoot });
  if (!ff.found) {
    console.log('⚠️  Skipping E2E FFmpeg test: ffmpeg not found on this machine.');
    return;
  }
  console.log(`Found FFmpeg: ${ff.path} (v${ff.version}, x264=${ff.hasLibx264}, x265=${ff.hasLibx265})`);

  const ffprobePath = path.join(path.dirname(ff.path), process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe');
  const hasFfprobe = fs.existsSync(ffprobePath);

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-alpha-mp4-e2e-'));
  const seqDir = path.join(workDir, 'seq');
  fs.mkdirSync(seqDir, { recursive: true });

  try {
    // Generate 15 synthetic Straight-Alpha RGBA PNG frames (300x300) starting at frame 00060
    // Simulating AE Work Area starting at 2.0s @ 30fps!
    execFileSync(ff.path, [
      '-y',
      '-hide_banner',
      '-loglevel', 'error',
      '-f', 'lavfi',
      '-i', 'color=c=0x00ff88@0.5:s=300x300:r=30:d=0.5,format=rgba',
      '-start_number', '60',
      path.join(seqDir, 'frame_%05d.png')
    ]);

    const scanned = exporter.scanPngSequence(seqDir);
    assert.strictEqual(scanned.count, 15);
    assert.strictEqual(scanned.startNumber, 60);

    // 1. Test H5 preset export (H.264, Left RGB Right Alpha, no vapc)
    const h5Out = path.join(workDir, 'demo_h5.mp4');
    const h5Res = await exporter.encodePngSequenceToAlphaMp4({
      ffmpegPath: ff.path,
      tempDir: seqDir,
      sourceWidth: 300,
      sourceHeight: 300,
      renderedFps: 30,
      outputFps: 30,
      audioPath: '',
      outputPath: h5Out,
      sceneId: 'h5',
      sceneConfig: presets.scenes.h5.defaults,
      globalConfig: { scaleMode: 'percent', scalePercent: 100, includeAudio: false }
    });

    assert.ok(fs.existsSync(h5Out) && h5Res.fileSize > 500);
    assert.strictEqual(h5Res.geometry.videoW, 600);
    assert.strictEqual(h5Res.geometry.videoH, 300);
    assert.strictEqual(h5Res.hasVapc, false);
    assert.strictEqual(vapc.readVapcBox(h5Out), null);

    if (hasFfprobe) {
      const probeH5 = JSON.parse(
        execFileSync(ffprobePath, ['-v', 'quiet', '-print_format', 'json', '-show_streams', h5Out]).toString('utf8')
      );
      const vs = probeH5.streams.find((s) => s.codec_type === 'video');
      assert.strictEqual(vs.codec_name, 'h264');
      assert.strictEqual(vs.width, 600);
      assert.strictEqual(vs.height, 300);
      assert.strictEqual(vs.pix_fmt, 'yuv420p');
      assert.strictEqual(Number(vs.nb_frames), 15);
    }

    // Verify Straight RGB & Alpha pixel accuracy in the decoded first frame (no premultiply dark halo)
    const rawRgb = execFileSync(ff.path, [
      '-hide_banner',
      '-loglevel', 'error',
      '-i', h5Out,
      '-vframes', '1',
      '-f', 'rawvideo',
      '-pix_fmt', 'rgb24',
      'pipe:1'
    ]);
    // Sample center of RGB half (x=150, y=150) and center of Alpha half (x=450, y=150)
    const stride = 600 * 3;
    const rgbIdx = 150 * stride + 150 * 3;
    const alphaIdx = 150 * stride + 450 * 3;
    const rgbSample = [rawRgb[rgbIdx], rawRgb[rgbIdx + 1], rawRgb[rgbIdx + 2]];
    const alphaSample = [rawRgb[alphaIdx], rawRgb[alphaIdx + 1], rawRgb[alphaIdx + 2]];
    // Input was #00ff88 @ 0.5 alpha -> RGB half must stay bright green (~0, ~255, ~136), NOT premultiplied (~0, 128, 68)
    assert.ok(rgbSample[0] < 25, `Expected R~0, got ${rgbSample[0]}`);
    assert.ok(rgbSample[1] > 230, `Expected straight G~255 (no dark halo), got ${rgbSample[1]}`);
    assert.ok(Math.abs(rgbSample[2] - 136) < 25, `Expected B~136, got ${rgbSample[2]}`);
    // Alpha half must be mid-gray (~128) across R/G/B
    assert.ok(Math.abs(alphaSample[0] - 128) < 20, `Expected alpha~128, got ${alphaSample[0]}`);
    console.log(`✅ H5 H.264 export verified: ${h5Res.fileSize} bytes, 600x300, 15 frames, Straight RGB=${JSON.stringify(rgbSample)}, Alpha=${JSON.stringify(alphaSample)}`);

    // 2. Test KRN preset export with H.265 (if libx265 available) + Alpha 1/2 Scale + 16px Align + vapc
    const krnCfg = Object.assign({}, presets.scenes.krn.defaults, {
      codec: ff.hasLibx265 ? 'h265' : 'h264',
      alphaHalfScale: true,
      enableVapc: true,
      pixelAlign: 16
    });
    const krnOut = path.join(workDir, 'demo_krn.mp4');
    const krnRes = await exporter.encodePngSequenceToAlphaMp4({
      ffmpegPath: ff.path,
      tempDir: seqDir,
      sourceWidth: 300,
      sourceHeight: 300,
      renderedFps: 30,
      outputFps: 24,
      audioPath: '',
      outputPath: krnOut,
      sceneId: 'krn',
      sceneConfig: krnCfg,
      globalConfig: { scaleMode: 'percent', scalePercent: 100, includeAudio: false }
    });

    // 300 + 150 = 450 -> align16 = 464; 300 -> align16 = 304
    assert.strictEqual(krnRes.geometry.videoW, 464);
    assert.strictEqual(krnRes.geometry.videoH, 304);
    assert.strictEqual(krnRes.hasVapc, true);

    const parsedVapc = vapc.readVapcBox(krnOut);
    assert.ok(parsedVapc && parsedVapc.info);
    assert.strictEqual(parsedVapc.info.w, 300);
    assert.strictEqual(parsedVapc.info.h, 300);
    assert.strictEqual(parsedVapc.info.videoW, 464);
    assert.strictEqual(parsedVapc.info.videoH, 304);
    assert.strictEqual(parsedVapc.info.fps, 24);
    assert.deepStrictEqual(parsedVapc.info.rgbFrame, [0, 0, 300, 300]);
    assert.deepStrictEqual(parsedVapc.info.aFrame, [300, 0, 150, 150]);

    if (hasFfprobe) {
      const probeKrn = JSON.parse(
        execFileSync(ffprobePath, ['-v', 'quiet', '-print_format', 'json', '-show_streams', krnOut]).toString('utf8')
      );
      const vs = probeKrn.streams.find((s) => s.codec_type === 'video');
      assert.strictEqual(vs.width, 464);
      assert.strictEqual(vs.height, 304);
      if (ff.hasLibx265) {
        assert.strictEqual(vs.codec_name, 'hevc');
        assert.strictEqual(vs.codec_tag_string, 'hvc1');
      }
    }
    console.log(`✅ KRN ${krnCfg.codec.toUpperCase()} + 1/2 Alpha + 16px align + vapc verified: ${krnRes.fileSize} bytes, 464x304`);

    // 3. Test ProRes 4444 .mov intermediate video mode (AE "High Quality with Alpha" / "带 Alpha 的高质量")
    const movDir = path.join(workDir, 'mov_intermediate');
    fs.mkdirSync(movDir, { recursive: true });
    const movIn = path.join(movDir, 'intermediate.mov');
    execFileSync(ff.path, [
      '-y',
      '-hide_banner',
      '-loglevel', 'error',
      '-f', 'lavfi',
      '-i', 'color=c=0x00ff88@0.5:s=300x300:r=25:d=0.4,format=rgba',
      '-c:v', 'prores_ks',
      '-profile:v', '4444',
      '-pix_fmt', 'yuva444p10le',
      movIn
    ]);
    const movH5Out = path.join(workDir, 'mov_h5.mp4');
    const movH5Res = await exporter.encodeIntermediateToAlphaMp4({
      ffmpegPath: ff.path,
      tempDir: movDir,
      inputMode: 'video',
      renderedFilePath: movIn,
      expectedFrames: 10,
      sourceWidth: 300,
      sourceHeight: 300,
      renderedFps: 25,
      outputFps: 25,
      audioPath: '',
      outputPath: movH5Out,
      sceneId: 'h5',
      sceneConfig: presets.scenes.h5.defaults,
      globalConfig: { scaleMode: 'percent', scalePercent: 100, includeAudio: false }
    });
    assert.ok(fs.existsSync(movH5Out) && movH5Res.fileSize > 500);
    assert.strictEqual(movH5Res.frameCount, 10);
    console.log(`✅ ProRes 4444 .mov -> H5 MP4 verified: ${movH5Res.fileSize} bytes, ${movH5Res.frameCount} frames`);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('❌ test-e2e-ffmpeg.js failed:', err);
  process.exit(1);
});
