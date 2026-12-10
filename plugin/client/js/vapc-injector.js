'use strict';

const fs = require('fs');

/**
 * Build standard Tencent VAP `vapc` JSON metadata payload.
 * Spec: { info: { v, f, w, h, videoW, videoH, orien, fps, isVapx, aFrame, rgbFrame } }
 */
function buildVapcPayload(params) {
  const geometry = params.geometry;
  if (!geometry) {
    throw new Error('buildVapcPayload requires geometry');
  }
  const frameCount = Math.max(1, Math.round(Number(params.frameCount) || 1));
  const fps = Math.max(1, Math.round(Number(params.fps) || 30));

  return {
    info: {
      v: 2,
      f: frameCount,
      w: geometry.displayW,
      h: geometry.displayH,
      videoW: geometry.videoW,
      videoH: geometry.videoH,
      orien: Number(params.orien) || 0,
      fps,
      isVapx: params.isVapx ? 1 : 0,
      aFrame: geometry.aFrame.slice(),
      rgbFrame: geometry.rgbFrame.slice()
    }
  };
}

/**
 * Parse all top-level ISO BMFF boxes in an MP4 file.
 */
function parseTopLevelBoxes(filePath) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const stat = fs.fstatSync(fd);
    const fileSize = stat.size;
    const boxes = [];
    let offset = 0;
    const headerBuf = Buffer.alloc(16);

    while (offset + 8 <= fileSize) {
      const bytesRead = fs.readSync(fd, headerBuf, 0, Math.min(16, fileSize - offset), offset);
      if (bytesRead < 8) break;

      const size32 = headerBuf.readUInt32BE(0);
      const type = headerBuf.toString('ascii', 4, 8);
      let boxSize = size32;
      let headerSize = 8;

      if (size32 === 1) {
        if (bytesRead < 16) break;
        const hi = headerBuf.readUInt32BE(8);
        const lo = headerBuf.readUInt32BE(12);
        boxSize = hi * 4294967296 + lo;
        headerSize = 16;
      } else if (size32 === 0) {
        boxSize = fileSize - offset;
      }

      if (boxSize < headerSize || offset + boxSize > fileSize) {
        break;
      }

      boxes.push({
        type,
        offset,
        headerSize,
        size: boxSize,
        dataOffset: offset + headerSize,
        dataSize: boxSize - headerSize
      });

      offset += boxSize;
    }

    return { fileSize, boxes };
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Read and parse the `vapc` box from an MP4 file if present.
 */
function readVapcBox(filePath) {
  const { boxes } = parseTopLevelBoxes(filePath);
  const vapcBox = boxes.find((b) => b.type === 'vapc');
  if (!vapcBox) return null;

  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(vapcBox.dataSize);
    fs.readSync(fd, buf, 0, vapcBox.dataSize, vapcBox.dataOffset);
    const text = buf.toString('utf8');
    return JSON.parse(text);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Append a top-level ISO BMFF `vapc` box to an MP4 file.
 * Appending at EOF keeps all moov/stco/co64 chunk offsets intact while complying
 * with VAP players that scan top-level boxes for `vapc`.
 */
function injectVapcBox(mp4FilePath, vapcPayload) {
  const jsonStr = JSON.stringify(vapcPayload);
  const payloadBuf = Buffer.from(jsonStr, 'utf8');
  const boxSize = 8 + payloadBuf.length;

  const boxBuf = Buffer.alloc(boxSize);
  boxBuf.writeUInt32BE(boxSize, 0);
  boxBuf.write('vapc', 4, 4, 'ascii');
  payloadBuf.copy(boxBuf, 8);

  // If the last box is already a `vapc` box, truncate it before writing the new one
  const { fileSize, boxes } = parseTopLevelBoxes(mp4FilePath);
  let writeOffset = fileSize;
  if (boxes.length > 0 && boxes[boxes.length - 1].type === 'vapc') {
    writeOffset = boxes[boxes.length - 1].offset;
    fs.truncateSync(mp4FilePath, writeOffset);
  }

  const fd = fs.openSync(mp4FilePath, 'r+');
  try {
    fs.writeSync(fd, boxBuf, 0, boxBuf.length, writeOffset);
  } finally {
    fs.closeSync(fd);
  }

  return {
    ok: true,
    offset: writeOffset,
    boxSize,
    payload: vapcPayload
  };
}

module.exports = {
  buildVapcPayload,
  parseTopLevelBoxes,
  readVapcBox,
  injectVapcBox
};
