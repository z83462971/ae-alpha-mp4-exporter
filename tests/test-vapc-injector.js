'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vapc = require(path.join(__dirname, '..', 'plugin', 'client', 'js', 'vapc-injector.js'));

function makeDummyBox(type, payloadStr) {
  const payload = Buffer.from(payloadStr, 'utf8');
  const buf = Buffer.alloc(8 + payload.length);
  buf.writeUInt32BE(buf.length, 0);
  buf.write(type, 4, 4, 'ascii');
  payload.copy(buf, 8);
  return buf;
}

const tmpFile = path.join(os.tmpdir(), `test-vapc-${Date.now()}.mp4`);
try {
  // Construct minimal valid top-level MP4 box sequence: ftyp + moov + mdat
  const mockMp4 = Buffer.concat([
    makeDummyBox('ftyp', 'isom0000isomiso2avc1mp41'),
    makeDummyBox('moov', 'mock-moov-data'),
    makeDummyBox('mdat', 'mock-video-bytes-0123456789')
  ]);
  fs.writeFileSync(tmpFile, mockMp4);

  assert.strictEqual(vapc.readVapcBox(tmpFile), null);

  const payload = vapc.buildVapcPayload({
    frameCount: 90,
    fps: 30,
    geometry: {
      displayW: 750,
      displayH: 750,
      videoW: 1136,
      videoH: 752,
      rgbFrame: [0, 0, 750, 750],
      aFrame: [750, 0, 376, 376]
    }
  });

  const injected = vapc.injectVapcBox(tmpFile, payload);
  assert.strictEqual(injected.ok, true);
  assert.strictEqual(injected.offset, mockMp4.length);

  const parsed = vapc.readVapcBox(tmpFile);
  assert.deepStrictEqual(parsed, payload);
  assert.strictEqual(parsed.info.v, 2);
  assert.strictEqual(parsed.info.f, 90);
  assert.strictEqual(parsed.info.videoW, 1136);
  assert.deepStrictEqual(parsed.info.aFrame, [750, 0, 376, 376]);

  // Re-injecting replaces the trailing vapc box cleanly instead of duplicating it
  const updatedPayload = vapc.buildVapcPayload({
    frameCount: 120,
    fps: 24,
    geometry: {
      displayW: 500,
      displayH: 500,
      videoW: 1008,
      videoH: 512,
      rgbFrame: [0, 0, 500, 500],
      aFrame: [500, 0, 500, 500]
    }
  });
  vapc.injectVapcBox(tmpFile, updatedPayload);

  const boxList = vapc.parseTopLevelBoxes(tmpFile).boxes.map((b) => b.type);
  assert.deepStrictEqual(boxList, ['ftyp', 'moov', 'mdat', 'vapc']);
  assert.strictEqual(vapc.readVapcBox(tmpFile).info.f, 120);

  console.log('✅ test-vapc-injector.js: All assertions passed!');
} finally {
  if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
}
