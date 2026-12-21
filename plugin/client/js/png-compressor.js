'use strict';

/**
 * Dual-engine TinyPNG-style PNG compressor:
 *  1. Primary engine: `pngquant` (libimagequant) when available locally or bundled.
 *  2. Zero-dependency built-in fallback: Pure Node.js 4D RGBA weighted median-cut quantizer
 *     with Floyd-Steinberg dithering, full 8-bit Alpha tRNS palette, adaptive scanline filtering,
 *     and zlib level-9 compression (works 100% offline on macOS & Windows).
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { spawn } = require('child_process');
const ffmpegLocator = require('./ffmpeg-locator');

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const COMPRESSION_TIERS = {
  high: {
    id: 'high',
    label: '高画质',
    maxColors: 256,
    minQuality: 75,
    maxQuality: 95,
    ditherStrength: 0.75
  },
  balanced: {
    id: 'balanced',
    label: '均衡推荐',
    maxColors: 256,
    minQuality: 65,
    maxQuality: 80,
    ditherStrength: 0.65
  },
  compact: {
    id: 'compact',
    label: '极限压缩',
    maxColors: 128,
    minQuality: 45,
    maxQuality: 65,
    ditherStrength: 0.5
  }
};

const TARGET_SIZE_LADDER = [
  { maxColors: 256, minQuality: 75, maxQuality: 95, ditherStrength: 0.75 },
  { maxColors: 256, minQuality: 65, maxQuality: 80, ditherStrength: 0.65 },
  { maxColors: 192, minQuality: 55, maxQuality: 72, ditherStrength: 0.6 },
  { maxColors: 128, minQuality: 45, maxQuality: 65, ditherStrength: 0.52 },
  { maxColors: 96, minQuality: 35, maxQuality: 55, ditherStrength: 0.45 },
  { maxColors: 64, minQuality: 25, maxQuality: 45, ditherStrength: 0.4 },
  { maxColors: 48, minQuality: 15, maxQuality: 35, ditherStrength: 0.35 },
  { maxColors: 32, minQuality: 5, maxQuality: 25, ditherStrength: 0.3 },
  { maxColors: 16, minQuality: 0, maxQuality: 15, ditherStrength: 0.2 }
];

// ---- CRC32 Table for PNG chunk encoding ----
const CRC32_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  CRC32_TABLE[n] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(typeStr, dataBuf) {
  const len = dataBuf.length;
  const out = Buffer.allocUnsafe(12 + len);
  out.writeUInt32BE(len, 0);
  out.write(typeStr, 4, 4, 'ascii');
  if (len > 0) dataBuf.copy(out, 8);
  const crc = crc32(out.subarray(4, 8 + len));
  out.writeUInt32BE(crc, 8 + len);
  return out;
}

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/**
 * Decode a PNG buffer (non-interlaced ColorType 0, 2, 3, 4, 6; bitDepth 8 or 16) into straight 8-bit RGBA.
 */
function decodePngToRgba(pngBuf) {
  if (!Buffer.isBuffer(pngBuf) || pngBuf.length < 33 || !pngBuf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error('无效的 PNG 文件头');
  }

  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let plte = null;
  let trns = null;
  const idatChunks = [];

  while (offset + 8 <= pngBuf.length) {
    const length = pngBuf.readUInt32BE(offset);
    const type = pngBuf.toString('ascii', offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > pngBuf.length) break;

    if (type === 'IHDR') {
      width = pngBuf.readUInt32BE(dataStart);
      height = pngBuf.readUInt32BE(dataStart + 4);
      bitDepth = pngBuf[dataStart + 8];
      colorType = pngBuf[dataStart + 9];
      interlace = pngBuf[dataStart + 12];
    } else if (type === 'PLTE') {
      plte = pngBuf.subarray(dataStart, dataEnd);
    } else if (type === 'tRNS') {
      trns = pngBuf.subarray(dataStart, dataEnd);
    } else if (type === 'IDAT') {
      idatChunks.push(pngBuf.subarray(dataStart, dataEnd));
    } else if (type === 'IEND') {
      break;
    }
    offset = dataEnd + 4;
  }

  if (!width || !height || idatChunks.length === 0) {
    throw new Error('PNG 缺少 IHDR 或 IDAT 数据');
  }
  if (interlace !== 0) {
    throw new Error('暂不支持 Adam7 交错 PNG 的纯 JS 解码');
  }
  if (bitDepth !== 8 && bitDepth !== 16) {
    throw new Error(`暂不支持 ${bitDepth}-bit PNG 的纯 JS 解码`);
  }

  const channelsMap = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
  const channels = channelsMap[colorType];
  if (!channels) {
    throw new Error(`不支持的 PNG 色彩类型: ${colorType}`);
  }

  const bytesPerChannel = bitDepth === 16 ? 2 : 1;
  const bpp = channels * bytesPerChannel;
  const rowBytes = width * bpp;
  const raw = zlib.inflateSync(Buffer.concat(idatChunks));
  const recon = Buffer.allocUnsafe(height * rowBytes);

  let inPos = 0;
  for (let y = 0; y < height; y++) {
    const filterType = raw[inPos++];
    const rowOff = y * rowBytes;
    const prevOff = (y - 1) * rowBytes;

    for (let x = 0; x < rowBytes; x++) {
      const filt = raw[inPos++];
      const a = x >= bpp ? recon[rowOff + x - bpp] : 0;
      const b = y > 0 ? recon[prevOff + x] : 0;
      const c = (x >= bpp && y > 0) ? recon[prevOff + x - bpp] : 0;
      let val;
      if (filterType === 0) val = filt;
      else if (filterType === 1) val = (filt + a) & 0xff;
      else if (filterType === 2) val = (filt + b) & 0xff;
      else if (filterType === 3) val = (filt + ((a + b) >> 1)) & 0xff;
      else if (filterType === 4) val = (filt + paethPredictor(a, b, c)) & 0xff;
      else val = filt;
      recon[rowOff + x] = val;
    }
  }

  const rgba = new Uint8Array(width * height * 4);
  let pIdx = 0;
  for (let y = 0; y < height; y++) {
    const rowOff = y * rowBytes;
    for (let x = 0; x < width; x++) {
      const src = rowOff + x * bpp;
      if (colorType === 6) {
        if (bitDepth === 8) {
          rgba[pIdx++] = recon[src];
          rgba[pIdx++] = recon[src + 1];
          rgba[pIdx++] = recon[src + 2];
          rgba[pIdx++] = recon[src + 3];
        } else {
          rgba[pIdx++] = recon[src];
          rgba[pIdx++] = recon[src + 2];
          rgba[pIdx++] = recon[src + 4];
          rgba[pIdx++] = recon[src + 6];
        }
      } else if (colorType === 2) {
        const r = recon[src];
        const g = recon[src + bytesPerChannel];
        const b = recon[src + bytesPerChannel * 2];
        rgba[pIdx++] = r;
        rgba[pIdx++] = g;
        rgba[pIdx++] = b;
        rgba[pIdx++] = 255;
      } else if (colorType === 3) {
        const idx = recon[src];
        rgba[pIdx++] = plte && idx * 3 + 2 < plte.length ? plte[idx * 3] : 0;
        rgba[pIdx++] = plte && idx * 3 + 2 < plte.length ? plte[idx * 3 + 1] : 0;
        rgba[pIdx++] = plte && idx * 3 + 2 < plte.length ? plte[idx * 3 + 2] : 0;
        rgba[pIdx++] = trns && idx < trns.length ? trns[idx] : 255;
      } else if (colorType === 4) {
        const g = recon[src];
        const a = recon[src + bytesPerChannel];
        rgba[pIdx++] = g;
        rgba[pIdx++] = g;
        rgba[pIdx++] = g;
        rgba[pIdx++] = a;
      } else {
        const g = recon[src];
        rgba[pIdx++] = g;
        rgba[pIdx++] = g;
        rgba[pIdx++] = g;
        rgba[pIdx++] = 255;
      }
    }
  }

  return { width, height, rgba };
}

/**
 * 4D RGBA weighted median-cut color quantization preserving 8-bit semi-transparent alpha.
 * Returns palette: Array<[r, g, b, a]> (sorted by ascending alpha so tRNS chunk stays minimal).
 */
function quantizeRgbaPalette(rgba, maxColors) {
  const limit = Math.max(2, Math.min(256, Math.round(maxColors || 256)));
  const totalPixels = rgba.length / 4;
  const hist = new Map();
  let hasFullyTransparent = false;

  // Build 5-5-5-4 quantized histogram (fast & preserves smooth alpha feathering)
  for (let i = 0; i < totalPixels; i++) {
    const off = i * 4;
    const a = rgba[off + 3];
    if (a === 0) {
      hasFullyTransparent = true;
      continue;
    }
    const r = rgba[off];
    const g = rgba[off + 1];
    const b = rgba[off + 2];
    const key = ((r >> 3) << 14) | ((g >> 3) << 9) | ((b >> 3) << 4) | (a >> 4);
    let entry = hist.get(key);
    if (!entry) {
      entry = { rSum: 0, gSum: 0, bSum: 0, aSum: 0, count: 0, r: 0, g: 0, b: 0, a: 0 };
      hist.set(key, entry);
    }
    entry.rSum += r;
    entry.gSum += g;
    entry.bSum += b;
    entry.aSum += a;
    entry.count++;
  }

  const bins = [];
  for (const entry of hist.values()) {
    entry.r = entry.rSum / entry.count;
    entry.g = entry.gSum / entry.count;
    entry.b = entry.bSum / entry.count;
    entry.a = entry.aSum / entry.count;
    bins.push(entry);
  }

  const targetOpaqueColors = hasFullyTransparent ? Math.max(1, limit - 1) : limit;
  const palette = [];
  if (hasFullyTransparent) {
    palette.push([0, 0, 0, 0]);
  }
  if (bins.length === 0) {
    if (palette.length === 0) palette.push([0, 0, 0, 0]);
    return palette;
  }

  // Perceptual weights prioritizing alpha feathering & luminance
  const W_R = 1.0;
  const W_G = 1.25;
  const W_B = 0.85;
  const W_A = 1.65;

  function makeBox(items) {
    let minR = 255, maxR = 0;
    let minG = 255, maxG = 0;
    let minB = 255, maxB = 0;
    let minA = 255, maxA = 0;
    let count = 0;

    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      if (it.r < minR) minR = it.r;
      if (it.r > maxR) maxR = it.r;
      if (it.g < minG) minG = it.g;
      if (it.g > maxG) maxG = it.g;
      if (it.b < minB) minB = it.b;
      if (it.b > maxB) maxB = it.b;
      if (it.a < minA) minA = it.a;
      if (it.a > maxA) maxA = it.a;
      count += it.count;
    }

    const rSpan = (maxR - minR) * W_R;
    const gSpan = (maxG - minG) * W_G;
    const bSpan = (maxB - minB) * W_B;
    const aSpan = (maxA - minA) * W_A;
    const maxSpan = Math.max(rSpan, gSpan, bSpan, aSpan);

    let axis = 'r';
    if (gSpan === maxSpan) axis = 'g';
    else if (bSpan === maxSpan) axis = 'b';
    else if (aSpan === maxSpan) axis = 'a';

    // Score balances population and color/alpha spread
    const score = items.length > 1 ? maxSpan * Math.pow(count, 0.45) : 0;
    return { items, count, axis, maxSpan, score };
  }

  const boxes = [makeBox(bins)];

  while (boxes.length < targetOpaqueColors) {
    let bestIdx = -1;
    let bestScore = 0;
    for (let i = 0; i < boxes.length; i++) {
      if (boxes[i].score > bestScore && boxes[i].items.length > 1) {
        bestScore = boxes[i].score;
        bestIdx = i;
      }
    }
    if (bestIdx < 0) break;

    const box = boxes[bestIdx];
    const axis = box.axis;
    box.items.sort((x, y) => x[axis] - y[axis]);

    const half = box.count / 2;
    let acc = 0;
    let splitIdx = 1;
    for (let i = 0; i < box.items.length - 1; i++) {
      acc += box.items[i].count;
      splitIdx = i + 1;
      if (acc >= half) break;
    }

    const left = box.items.slice(0, splitIdx);
    const right = box.items.slice(splitIdx);
    boxes.splice(bestIdx, 1, makeBox(left), makeBox(right));
  }

  const colors = [];
  for (let i = 0; i < boxes.length; i++) {
    const items = boxes[i].items;
    let rSum = 0, gSum = 0, bSum = 0, aSum = 0, cnt = 0;
    for (let j = 0; j < items.length; j++) {
      rSum += items[j].rSum;
      gSum += items[j].gSum;
      bSum += items[j].bSum;
      aSum += items[j].aSum;
      cnt += items[j].count;
    }
    if (cnt > 0) {
      colors.push([
        Math.max(0, Math.min(255, Math.round(rSum / cnt))),
        Math.max(0, Math.min(255, Math.round(gSum / cnt))),
        Math.max(0, Math.min(255, Math.round(bSum / cnt))),
        Math.max(1, Math.min(255, Math.round(aSum / cnt)))
      ]);
    }
  }

  // Sort translucent entries first so tRNS chunk can truncate trailing 255s
  colors.sort((c1, c2) => c1[3] - c2[3]);
  for (let i = 0; i < colors.length; i++) {
    palette.push(colors[i]);
  }
  return palette;
}

/**
 * Map RGBA pixels to palette indices with optional Alpha-safe Floyd-Steinberg error diffusion.
 */
function mapRgbaToPaletteIndices(rgba, width, height, palette, ditherStrength) {
  const palLen = palette.length;
  const palR = new Int16Array(palLen);
  const palG = new Int16Array(palLen);
  const palB = new Int16Array(palLen);
  const palA = new Int16Array(palLen);
  let transparentIdx = -1;

  for (let i = 0; i < palLen; i++) {
    palR[i] = palette[i][0];
    palG[i] = palette[i][1];
    palB[i] = palette[i][2];
    palA[i] = palette[i][3];
    if (palA[i] === 0 && transparentIdx < 0) transparentIdx = i;
  }

  const cache = new Map();
  function findNearest(r, g, b, a) {
    if (a <= 0 && transparentIdx >= 0) return transparentIdx;
    const cr = r < 0 ? 0 : (r > 255 ? 255 : r);
    const cg = g < 0 ? 0 : (g > 255 ? 255 : g);
    const cb = b < 0 ? 0 : (b > 255 ? 255 : b);
    const ca = a < 0 ? 0 : (a > 255 ? 255 : a);

    // Quantize cache key slightly for high hit rate while preserving accuracy
    const key = ((cr >> 1) << 21) | ((cg >> 1) << 14) | ((cb >> 1) << 7) | (ca >> 1);
    const hit = cache.get(key);
    if (hit !== undefined) return hit;

    let bestIdx = 0;
    let bestDist = Infinity;
    for (let i = 0; i < palLen; i++) {
      const da = ca - palA[i];
      // Weight RGB differences by alpha so transparent colors match primarily on alpha
      const dr = cr - palR[i];
      const dg = cg - palG[i];
      const db = cb - palB[i];
      const dist = dr * dr * 1.0 + dg * dg * 1.45 + db * db * 0.72 + da * da * 2.6;
      if (dist < bestDist) {
        bestDist = dist;
        bestIdx = i;
        if (dist === 0) break;
      }
    }
    if (cache.size < 65536) cache.set(key, bestIdx);
    return bestIdx;
  }

  const indices = new Uint8Array(width * height);
  const strength = Math.max(0, Math.min(1, Number(ditherStrength) || 0));

  if (strength <= 0.01) {
    for (let i = 0; i < width * height; i++) {
      const off = i * 4;
      indices[i] = findNearest(rgba[off], rgba[off + 1], rgba[off + 2], rgba[off + 3]);
    }
    return indices;
  }

  // Rolling 2-row error buffer for Floyd-Steinberg dithering
  let curErr = new Float32Array((width + 2) * 4);
  let nxtErr = new Float32Array((width + 2) * 4);

  for (let y = 0; y < height; y++) {
    nxtErr.fill(0);
    const rowPix = y * width;

    for (let x = 0; x < width; x++) {
      const p = rowPix + x;
      const off = p * 4;
      const origA = rgba[off + 3];
      if (origA === 0 && transparentIdx >= 0) {
        indices[p] = transparentIdx;
        continue;
      }

      const eOff = (x + 1) * 4;
      const r = Math.round(rgba[off] + curErr[eOff]);
      const g = Math.round(rgba[off + 1] + curErr[eOff + 1]);
      const b = Math.round(rgba[off + 2] + curErr[eOff + 2]);
      const a = Math.round(origA + curErr[eOff + 3]);

      const idx = findNearest(r, g, b, a);
      indices[p] = idx;

      // Clamp diffused error to avoid speckling artifacts
      const er = Math.max(-48, Math.min(48, (r - palR[idx]) * strength));
      const eg = Math.max(-48, Math.min(48, (g - palG[idx]) * strength));
      const eb = Math.max(-48, Math.min(48, (b - palB[idx]) * strength));
      const ea = Math.max(-32, Math.min(32, (a - palA[idx]) * strength));

      const rightOff = (x + 2) * 4;
      curErr[rightOff] += er * (7 / 16);
      curErr[rightOff + 1] += eg * (7 / 16);
      curErr[rightOff + 2] += eb * (7 / 16);
      curErr[rightOff + 3] += ea * (7 / 16);

      const dlOff = x * 4;
      nxtErr[dlOff] += er * (3 / 16);
      nxtErr[dlOff + 1] += eg * (3 / 16);
      nxtErr[dlOff + 2] += eb * (3 / 16);
      nxtErr[dlOff + 3] += ea * (3 / 16);

      const dnOff = (x + 1) * 4;
      nxtErr[dnOff] += er * (5 / 16);
      nxtErr[dnOff + 1] += eg * (5 / 16);
      nxtErr[dnOff + 2] += eb * (5 / 16);
      nxtErr[dnOff + 3] += ea * (5 / 16);

      const drOff = (x + 2) * 4;
      nxtErr[drOff] += er * (1 / 16);
      nxtErr[drOff + 1] += eg * (1 / 16);
      nxtErr[drOff + 2] += eb * (1 / 16);
      nxtErr[drOff + 3] += ea * (1 / 16);
    }

    const tmp = curErr;
    curErr = nxtErr;
    nxtErr = tmp;
  }

  return indices;
}

/**
 * Encode indexed palette + 8-bit Alpha tRNS into a compact standard PNG-8 buffer.
 */
function encodeIndexedPng(width, height, indices, palette) {
  const ihdr = Buffer.allocUnsafe(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // 8-bit indexed
  ihdr[9] = 3; // ColorType 3 = Indexed-color
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const plte = Buffer.allocUnsafe(palette.length * 3);
  let lastAlphaIdx = -1;
  for (let i = 0; i < palette.length; i++) {
    plte[i * 3] = palette[i][0];
    plte[i * 3 + 1] = palette[i][1];
    plte[i * 3 + 2] = palette[i][2];
    if (palette[i][3] < 255) lastAlphaIdx = i;
  }

  const chunks = [
    PNG_SIGNATURE,
    makePngChunk('IHDR', ihdr),
    makePngChunk('PLTE', plte)
  ];

  if (lastAlphaIdx >= 0) {
    const trns = Buffer.allocUnsafe(lastAlphaIdx + 1);
    for (let i = 0; i <= lastAlphaIdx; i++) {
      trns[i] = palette[i][3];
    }
    chunks.push(makePngChunk('tRNS', trns));
  }

  // Filter strategy comparison: for indexed PNGs, Filter 0 (None) usually compresses best,
  // while Sub/Up can help smooth gradients; test Filter 0 vs heuristic per-row adaptive and pick smaller.
  const stride = width + 1;
  const rawNone = Buffer.allocUnsafe(height * stride);
  for (let y = 0; y < height; y++) {
    const dst = y * stride;
    rawNone[dst] = 0;
    const srcStart = y * width;
    for (let x = 0; x < width; x++) {
      rawNone[dst + 1 + x] = indices[srcStart + x];
    }
  }

  const idatNone = zlib.deflateSync(rawNone, { level: 9 });

  // Also try PNG Sub filter (filter type 1) on horizontal runs
  const rawSub = Buffer.allocUnsafe(height * stride);
  for (let y = 0; y < height; y++) {
    const dst = y * stride;
    rawSub[dst] = 1;
    const srcStart = y * width;
    let prev = 0;
    for (let x = 0; x < width; x++) {
      const cur = indices[srcStart + x];
      rawSub[dst + 1 + x] = (cur - prev) & 0xff;
      prev = cur;
    }
  }
  const idatSub = zlib.deflateSync(rawSub, { level: 9 });

  const bestIdat = idatSub.length < idatNone.length ? idatSub : idatNone;
  chunks.push(makePngChunk('IDAT', bestIdat));
  chunks.push(makePngChunk('IEND', Buffer.alloc(0)));

  return Buffer.concat(chunks);
}

/**
 * Pure JS TinyPNG-style single-pass compression from decoded RGBA buffer.
 */
function compressRgbaBufferBuiltin(decoded, opts) {
  const maxColors = Math.max(2, Math.min(256, Math.round(opts.maxColors || 256)));
  const ditherStrength = opts.ditherStrength != null ? opts.ditherStrength : 0.65;
  const palette = quantizeRgbaPalette(decoded.rgba, maxColors);
  const indices = mapRgbaToPaletteIndices(decoded.rgba, decoded.width, decoded.height, palette, ditherStrength);
  const pngBuf = encodeIndexedPng(decoded.width, decoded.height, indices, palette);
  return {
    buffer: pngBuf,
    size: pngBuf.length,
    colors: palette.length
  };
}

function locatePngquant(options) {
  const opts = options || {};
  const candidates = ffmpegLocator.getToolCandidatePaths('pngquant', opts.extensionRoot);
  for (const p of candidates) {
    if (ffmpegLocator.isExecutableFile(p)) {
      return { found: true, path: p };
    }
  }
  return { found: false, path: '' };
}

function runPngquant(pngquantPath, inputPath, outputPath, opts, cancelToken) {
  return new Promise((resolve, reject) => {
    const colors = Math.max(2, Math.min(256, Math.round(opts.maxColors || 256)));
    const args = ['--force', '--strip', '--speed=1'];
    if (opts.minQuality != null && opts.maxQuality != null) {
      args.push(`--quality=${Math.max(0, Math.round(opts.minQuality))}-${Math.min(100, Math.round(opts.maxQuality))}`);
    }
    args.push(String(colors), '--output', outputPath, inputPath);

    const child = spawn(pngquantPath, args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });

    let stderr = '';
    let cancelled = false;

    const onCancel = () => {
      cancelled = true;
      try { child.kill('SIGTERM'); } catch (e) {}
    };
    if (cancelToken) {
      if (cancelToken.cancelled) onCancel();
      else cancelToken.listeners.push(onCancel);
    }

    child.stderr.on('data', (c) => {
      stderr += c.toString('utf8');
      if (stderr.length > 4096) stderr = stderr.slice(-4096);
    });

    child.on('error', (err) => reject(err));
    child.on('close', (code) => {
      if (cancelled) {
        reject(new Error('EXPORT_CANCELLED'));
        return;
      }
      // Exit code 98/99 means image could not meet --quality min threshold
      if (code === 98 || code === 99) {
        resolve({ ok: false, qualityRejected: true, code });
        return;
      }
      if (code !== 0 || !fs.existsSync(outputPath)) {
        reject(new Error(stderr.trim() || `pngquant 退出异常 (code=${code})`));
        return;
      }
      resolve({ ok: true, size: fs.statSync(outputPath).size });
    });
  });
}

async function runPngquantWithRelaxFallback(pngquantPath, inputPath, outputPath, step, cancelToken) {
  const first = await runPngquant(pngquantPath, inputPath, outputPath, step, cancelToken);
  if (first.ok) return first;

  // Retry without lower quality bound so pngquant always succeeds cleanly
  const relaxed = await runPngquant(
    pngquantPath,
    inputPath,
    outputPath,
    { maxColors: step.maxColors, minQuality: 0, maxQuality: step.maxQuality },
    cancelToken
  );
  if (relaxed.ok) return relaxed;

  // Final attempt with color count only
  return await runPngquant(
    pngquantPath,
    inputPath,
    outputPath,
    { maxColors: step.maxColors },
    cancelToken
  );
}

/**
 * Compress a PNG file using TinyPNG-style 8-bit Alpha quantization.
 * Supports quality tiers (`high` / `balanced` / `compact`) and optional `targetSizeKB` cap.
 * Guarantees output is never larger than the original PNG.
 */
async function compressPngFile(params) {
  const {
    inputPath,
    outputPath,
    tier,
    targetSizeEnabled,
    targetSizeKB,
    pngquantPath,
    forceBuiltin,
    extensionRoot,
    cancelToken
  } = params;

  const origBuf = fs.readFileSync(inputPath);
  const originalSize = origBuf.length;
  const selectedTier = COMPRESSION_TIERS[tier] || COMPRESSION_TIERS.balanced;
  const wantTarget = Boolean(targetSizeEnabled);
  const targetKB = Math.max(5, Math.round(Number(targetSizeKB) || 100));
  const targetBytes = targetKB * 1024;

  let pqBin = '';
  if (!forceBuiltin) {
    if (pngquantPath && ffmpegLocator.isExecutableFile(pngquantPath)) {
      pqBin = pngquantPath;
    } else {
      const detected = locatePngquant({ extensionRoot });
      if (detected.found) pqBin = detected.path;
    }
  }

  // Build steps: single tier pass, or ladder from selected tier down to 16 colors when targetSizeEnabled
  let steps;
  if (!wantTarget) {
    steps = [selectedTier];
  } else {
    const startIdx = selectedTier.id === 'compact' ? 3 : (selectedTier.id === 'balanced' ? 1 : 0);
    steps = TARGET_SIZE_LADDER.slice(startIdx);
  }

  let bestBuf = null;
  let bestSize = Infinity;
  let bestColors = selectedTier.maxColors;
  let attempts = 0;
  let engine = pqBin ? 'pngquant' : 'builtin-quant';

  // Engine 1: Try pngquant (libimagequant)
  if (pqBin) {
    const tmpOut = `${outputPath}.pq_tmp_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.png`;
    try {
      for (let i = 0; i < steps.length; i++) {
        if (cancelToken && cancelToken.cancelled) throw new Error('EXPORT_CANCELLED');
        attempts++;
        const step = steps[i];
        const res = await runPngquantWithRelaxFallback(pqBin, inputPath, tmpOut, step, cancelToken);
        if (res && res.ok) {
          const curBuf = fs.readFileSync(tmpOut);
          if (curBuf.length < bestSize) {
            bestBuf = curBuf;
            bestSize = curBuf.length;
            bestColors = step.maxColors;
          }
          if (!wantTarget || curBuf.length <= targetBytes) {
            break;
          }
        }
      }
    } catch (err) {
      if (err && err.message === 'EXPORT_CANCELLED') throw err;
      // Fall through cleanly to built-in pure JS engine if pngquant binary fails
      bestBuf = null;
      bestSize = Infinity;
      engine = 'builtin-quant';
    } finally {
      try { if (fs.existsSync(tmpOut)) fs.unlinkSync(tmpOut); } catch (e) {}
    }
  }

  // Engine 2: Built-in zero-dependency pure JS 4D RGBA quantizer
  if (!bestBuf) {
    engine = 'builtin-quant';
    const decoded = decodePngToRgba(origBuf);
    for (let i = 0; i < steps.length; i++) {
      if (cancelToken && cancelToken.cancelled) throw new Error('EXPORT_CANCELLED');
      attempts++;
      const step = steps[i];
      const res = compressRgbaBufferBuiltin(decoded, step);
      if (res.size < bestSize) {
        bestBuf = res.buffer;
        bestSize = res.size;
        bestColors = res.colors;
      }
      if (!wantTarget || res.size <= targetBytes) {
        break;
      }
    }
  }

  // Never emit a file larger than the original lossless PNG
  let usedOriginal = false;
  let finalBuf = bestBuf;
  if (!finalBuf || finalBuf.length >= originalSize) {
    finalBuf = origBuf;
    usedOriginal = true;
  }

  fs.writeFileSync(outputPath, finalBuf);
  const compressedSize = finalBuf.length;
  const savedBytes = Math.max(0, originalSize - compressedSize);
  const savedPercent = originalSize > 0
    ? Number(((savedBytes / originalSize) * 100).toFixed(1))
    : 0;

  return {
    outputPath,
    engine: usedOriginal ? 'original-lossless' : engine,
    originalSize,
    compressedSize,
    savedBytes,
    savedPercent,
    colors: usedOriginal ? 0 : bestColors,
    attempts,
    usedOriginal,
    targetSizeControl: {
      enabled: wantTarget,
      targetKB,
      targetBytes,
      met: !wantTarget || compressedSize <= targetBytes
    }
  };
}

module.exports = {
  COMPRESSION_TIERS,
  TARGET_SIZE_LADDER,
  decodePngToRgba,
  quantizeRgbaPalette,
  mapRgbaToPaletteIndices,
  encodeIndexedPng,
  locatePngquant,
  compressPngFile
};
