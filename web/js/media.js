/**
 * 媒体与固件处理模块：TXT 编码探测与 HZK16-safe GB2312 转码、ESP-IDF 镜像解析、
 * 1-bit 墨水屏抖动算法与 4000 B 锁屏图载荷打包（1:1 对齐 TransferMedia.kt）。
 */

export const LOCK_W = 250;
export const LOCK_VISIBLE_H = 122;
export const LOCK_TOTAL_H = 128;
export const LOCK_Y_OFFSET = 6;
export const LOCK_IMAGE_BYTES = 4000;
export const MAX_IMAGE = 0x1F0000;
export const MAX_BOOK_BYTES = 7 * 1024 * 1024;
export const MIN_ZOOM = 0.25;
export const MAX_ZOOM = 6.0;

export const ENC_ASCII = 0;
export const ENC_GB2312 = 1;

// 原版 Miaopaper 4×4 Bayer 有序抖动矩阵
const BAYER_4X4 = [
  1, 9, 3, 11,
  13, 5, 15, 7,
  4, 12, 2, 10,
  16, 8, 14, 6,
];

export const DITHER_MODES = [
  { id: 'atkinson', label: '清晰' },
  { id: 'floyd', label: '细腻' },
  { id: 'bayer', label: '网点' },
  { id: 'threshold', label: '黑白' },
];

export function defaultLockParams() {
  return {
    offsetX: 0,
    offsetY: 0,
    zoom: 1,
    rotation: 0,
    fitMode: 'fill',
    ditherMode: 'atkinson',
    brightness: 0,
    contrast: 0,
    invert: false,
  };
}

export function isDefaultLockParams(p) {
  return (
    p.offsetX === 0 &&
    p.offsetY === 0 &&
    p.zoom === 1 &&
    p.rotation === 0 &&
    p.fitMode === 'fill' &&
    p.ditherMode === 'atkinson' &&
    p.brightness === 0 &&
    p.contrast === 0 &&
    !p.invert
  );
}

export function formatSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function bytesToHex(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

/* ---------------- 纯 JS SHA-256 兜底（兼容非安全上下文） ---------------- */

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function rotr(x, n) {
  return (x >>> n) | (x << (32 - n));
}

export function sha256Fallback(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const bitLen = bytes.length * 8;
  const padLen = ((bytes.length + 9 + 63) & ~63);
  const buf = new Uint8Array(padLen);
  buf.set(bytes);
  buf[bytes.length] = 0x80;
  const view = new DataView(buf.buffer);
  const hi = Math.floor(bitLen / 0x100000000);
  const lo = bitLen >>> 0;
  view.setUint32(padLen - 8, hi, false);
  view.setUint32(padLen - 4, lo, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  for (let off = 0; off < padLen; off += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(off + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = h0; let b = h1; let c = h2; let d = h3;
    let e = h4; let f = h5; let g = h6; let h = h7;

    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ ((~e) & g);
      const t1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;

      h = g; g = f; f = e; e = (d + t1) >>> 0;
      d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }

    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }

  const out = new Uint8Array(32);
  const ov = new DataView(out.buffer);
  ov.setUint32(0, h0, false); ov.setUint32(4, h1, false);
  ov.setUint32(8, h2, false); ov.setUint32(12, h3, false);
  ov.setUint32(16, h4, false); ov.setUint32(20, h5, false);
  ov.setUint32(24, h6, false); ov.setUint32(28, h7, false);
  return out;
}

export async function sha256Bytes(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (globalThis.crypto && globalThis.crypto.subtle) {
    try {
      const digest = await globalThis.crypto.subtle.digest('SHA-256', u8);
      return new Uint8Array(digest);
    } catch {
      // 回退到纯 JS 实现
    }
  }
  return sha256Fallback(u8);
}

/* ---------------- ESP-IDF 镜像头解析 ---------------- */

function extractCStr(bytes, offset, maxLen) {
  if (offset + maxLen > bytes.length) return null;
  let end = offset;
  const limit = offset + maxLen;
  while (end < limit && bytes[end] !== 0) {
    const ch = bytes[end];
    if (ch < 0x20 || ch > 0x7E) return null;
    end++;
  }
  if (end === offset) return null;
  let s = '';
  for (let i = offset; i < end; i++) {
    s += String.fromCharCode(bytes[i]);
  }
  return s.trim() || null;
}

/**
 * 解析 ESP32-S3 app .bin（esp_app_desc_t 位于文件偏移 0x20）。
 * 注意：app_elf_sha256 在结构体偏移 144（文件偏移 0x20 + 144 = 0xB0），长度 32 B。
 */
export function parseEspAppDesc(bytes) {
  if (!bytes || bytes.length < 0x20 + 176) {
    return { projectName: null, version: null, appElfSha256: null };
  }
  const isDesc = (
    bytes[32] === 0x32 &&
    bytes[33] === 0x54 &&
    bytes[34] === 0xCD &&
    bytes[35] === 0xAB
  );
  if (!isDesc) {
    return { projectName: null, version: null, appElfSha256: null };
  }
  return {
    version: extractCStr(bytes, 32 + 16, 32),
    projectName: extractCStr(bytes, 32 + 48, 32),
    appElfSha256: bytes.slice(32 + 144, 32 + 144 + 32),
  };
}

export async function parseFirmwareInfo(fileName, rawBytes) {
  const bytes = rawBytes instanceof Uint8Array ? rawBytes : new Uint8Array(rawBytes);
  if (bytes.length > MAX_IMAGE) {
    throw new Error('不能超过 1.93 MB');
  }
  if (bytes.length < 0x1000 || bytes[0] !== 0xE9) {
    throw new Error('需 ESP32 app .bin');
  }
  const desc = parseEspAppDesc(bytes);
  const shaBytes = await sha256Bytes(bytes);
  return {
    fileName,
    bytes,
    sha256Bytes: shaBytes,
    sha256: bytesToHex(shaBytes),
    projectName: desc.projectName,
    version: desc.version,
    appElfSha256: desc.appElfSha256,
  };
}

/* ---------------- 零依赖 HZK16-safe GB2312 反向码表 ---------------- */

let gb2312ReverseMap = null;

function getGb2312ReverseMap() {
  if (gb2312ReverseMap) return gb2312ReverseMap;
  const map = new Map();
  const dec = new TextDecoder('gbk', { fatal: true });
  const pair = new Uint8Array(2);
  for (let hi = 0xA1; hi <= 0xF7; hi++) {
    pair[0] = hi;
    for (let lo = 0xA1; lo <= 0xFE; lo++) {
      pair[1] = lo;
      try {
        const ch = dec.decode(pair);
        if (ch.length === 1) {
          const cp = ch.codePointAt(0);
          if (cp > 0x7F && !map.has(cp)) {
            map.set(cp, (hi << 8) | lo);
          }
        }
      } catch {
        // 跳过未定义空洞码位
      }
    }
  }
  gb2312ReverseMap = map;
  return map;
}

function isValidDecode(raw, encoding) {
  try {
    new TextDecoder(encoding, { fatal: true }).decode(raw);
    return true;
  } catch {
    return false;
  }
}

export function detectTextEncoding(raw) {
  if (raw.length >= 3 && raw[0] === 0xEF && raw[1] === 0xBB && raw[2] === 0xBF) {
    return 'UTF-8';
  }
  if (raw.length >= 2 && raw[0] === 0xFF && raw[1] === 0xFE) {
    return 'UTF-16LE';
  }
  if (raw.length >= 2 && raw[0] === 0xFE && raw[1] === 0xFF) {
    return 'UTF-16BE';
  }
  let hasHigh = false;
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] >= 0x80) {
      hasHigh = true;
      break;
    }
  }
  if (!hasHigh) return 'ASCII';
  if (isValidDecode(raw, 'utf-8')) return 'UTF-8';
  if (isValidDecode(raw, 'gbk')) return 'GBK';
  return 'GBK';
}

function decodeText(raw, encoding) {
  if (encoding === 'UTF-8') {
    const off = (raw.length >= 3 && raw[0] === 0xEF && raw[1] === 0xBB && raw[2] === 0xBF) ? 3 : 0;
    return new TextDecoder('utf-8', { fatal: false }).decode(raw.subarray(off));
  }
  if (encoding === 'UTF-16LE') {
    return new TextDecoder('utf-16le', { fatal: false }).decode(raw.subarray(2));
  }
  if (encoding === 'UTF-16BE') {
    return new TextDecoder('utf-16be', { fatal: false }).decode(raw.subarray(2));
  }
  return new TextDecoder('gbk', { fatal: false }).decode(raw);
}

function normalizeLineEndingsAscii(raw) {
  const out = [];
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (c === 0x0D) {
      if (i + 1 < raw.length && raw[i + 1] === 0x0A) i++;
      out.push(0x0A);
    } else if (c !== 0) {
      out.push(c);
    }
  }
  return new Uint8Array(out);
}

function encodeHzkGb2312(text) {
  const map = getGb2312ReverseMap();
  const out = [];
  for (let i = 0; i < text.length; i++) {
    const cp = text.codePointAt(i);
    if (cp > 0xFFFF) i++;
    if (cp === 0x0D) {
      if (i + 1 < text.length && text.charCodeAt(i + 1) === 0x0A) i++;
      out.push(0x0A);
    } else if (cp === 0 || cp === 0xFEFF) {
      // 跳过 NUL 与 BOM
    } else if (cp < 0x80) {
      out.push(cp);
    } else {
      const gb = map.get(cp);
      if (gb !== undefined) {
        out.push((gb >> 8) & 0xFF, gb & 0xFF);
      } else {
        // 超出 GB2312 范围以全角空格占位，避免字节错位
        out.push(0xA1, 0xA1);
      }
    }
  }
  return new Uint8Array(out);
}

export function prepareTxtBook(fileName, rawInput) {
  const raw = rawInput instanceof Uint8Array ? rawInput : new Uint8Array(rawInput);
  if (raw.length < 16) {
    throw new Error('文件内容过短');
  }
  const dot = fileName.lastIndexOf('.');
  const cleanTitle = (dot > 0 ? fileName.slice(0, dot) : fileName).trim() || '未命名';
  const detected = detectTextEncoding(raw);

  if (detected === 'ASCII') {
    const normalized = normalizeLineEndingsAscii(raw);
    if (normalized.length > MAX_BOOK_BYTES) {
      throw new Error('电子书超过 7 MB 上限');
    }
    return {
      fileName,
      defaultTitle: cleanTitle,
      bytes: normalized,
      enc: ENC_ASCII,
      sourceEncoding: 'ASCII',
    };
  }

  const text = decodeText(raw, detected);
  const gbBytes = encodeHzkGb2312(text);
  if (gbBytes.length < 16) {
    throw new Error('转码后内容为空');
  }
  if (gbBytes.length > MAX_BOOK_BYTES) {
    throw new Error('电子书超过 7 MB 上限');
  }
  return {
    fileName,
    defaultTitle: cleanTitle,
    bytes: gbBytes,
    enc: ENC_GB2312,
    sourceEncoding: detected,
  };
}

/** 编码为固件 0x10 要求的 2..19 字节 GB2312 / ASCII 书名（绝不切半汉字）。 */
export function encodeBookTitle(title) {
  const trimmed = (title || '').trim() || 'Book';
  let hasNonAscii = false;
  for (let i = 0; i < trimmed.length; i++) {
    if (trimmed.charCodeAt(i) >= 0x80) {
      hasNonAscii = true;
      break;
    }
  }

  const out = [];
  if (!hasNonAscii) {
    for (let i = 0; i < trimmed.length; i++) {
      if (out.length >= 19) break;
      const c = trimmed.charCodeAt(i);
      if (c >= 0x20 && c <= 0x7E) out.push(c);
    }
  } else {
    const map = getGb2312ReverseMap();
    for (let i = 0; i < trimmed.length; i++) {
      const cp = trimmed.codePointAt(i);
      if (cp > 0xFFFF) i++;
      if (cp >= 0x20 && cp <= 0x7E) {
        if (out.length + 1 > 19) break;
        out.push(cp);
      } else {
        const gb = map.get(cp);
        if (gb !== undefined) {
          if (out.length + 2 > 19) break;
          out.push((gb >> 8) & 0xFF, gb & 0xFF);
        }
      }
    }
  }

  if (out.length === 0) {
    return new Uint8Array([0x42, 0x6F, 0x6F, 0x6B]); // "Book"
  }
  if (out.length === 1) {
    out.push(0x20);
  }
  return new Uint8Array(out);
}

/* ---------------- 锁屏图 1-bit 渲染与 4000 B 打包 ---------------- */

export function logicalScale(srcW, srcH, params) {
  const swap = ((params.rotation % 180) + 180) % 180 === 90;
  const rw = Math.max(1, swap ? srcH : srcW);
  const rh = Math.max(1, swap ? srcW : srcH);
  const base = params.fitMode === 'fit'
    ? Math.min(LOCK_W / rw, LOCK_VISIBLE_H / rh)
    : Math.max(LOCK_W / rw, LOCK_VISIBLE_H / rh);
  const zoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, params.zoom));
  return base * zoom;
}

/**
 * 纯像素二值化与打包核心（同时支持浏览器 Canvas 与 Node 自动化测试）。
 * rgba 为 250×122×4 的 Uint8ClampedArray / Uint8Array。
 */
export function ditherAndPackLockPixels(rgba, params) {
  const count = LOCK_W * LOCK_VISIBLE_H;
  const contrastClamped = Math.min(100, Math.max(-100, params.contrast || 0));
  const brightClamped = Math.min(100, Math.max(-100, params.brightness || 0));
  const contrastV = contrastClamped * 1.6;
  const contrastFactor = (259 * (contrastV + 255)) / (255 * (259 - contrastV));
  const brightDelta = brightClamped * 1.25;

  const gray = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    const off = i * 4;
    const r = rgba[off];
    const g = rgba[off + 1];
    const b = rgba[off + 2];
    const a = rgba[off + 3];
    const cr = (r * a + 255 * (255 - a)) / 255;
    const cg = (g * a + 255 * (255 - a)) / 255;
    const cb = (b * a + 255 * (255 - a)) / 255;
    let luma = 0.299 * cr + 0.587 * cg + 0.114 * cb;
    if (contrastClamped !== 0) {
      luma = (luma - 128) * contrastFactor + 128;
    }
    if (brightClamped !== 0) {
      luma += brightDelta;
    }
    if (luma < 0) luma = 0;
    else if (luma > 255) luma = 255;
    gray[i] = params.invert ? 255 - luma : luma;
  }

  const isBlack = new Uint8Array(count);
  const mode = params.ditherMode || 'atkinson';
  if (mode === 'atkinson') {
    for (let y = 0; y < LOCK_VISIBLE_H; y++) {
      const row = y * LOCK_W;
      for (let x = 0; x < LOCK_W; x++) {
        const idx = row + x;
        const old = gray[idx];
        const nv = old < 128 ? 0 : 255;
        isBlack[idx] = nv === 0 ? 1 : 0;
        const err = (old - nv) / 8;
        if (x + 1 < LOCK_W) gray[idx + 1] += err;
        if (x + 2 < LOCK_W) gray[idx + 2] += err;
        if (y + 1 < LOCK_VISIBLE_H) {
          const next = idx + LOCK_W;
          if (x > 0) gray[next - 1] += err;
          gray[next] += err;
          if (x + 1 < LOCK_W) gray[next + 1] += err;
        }
        if (y + 2 < LOCK_VISIBLE_H) {
          gray[idx + LOCK_W * 2] += err;
        }
      }
    }
  } else if (mode === 'floyd') {
    for (let y = 0; y < LOCK_VISIBLE_H; y++) {
      const row = y * LOCK_W;
      for (let x = 0; x < LOCK_W; x++) {
        const idx = row + x;
        const old = gray[idx];
        const nv = old < 128 ? 0 : 255;
        isBlack[idx] = nv === 0 ? 1 : 0;
        const err = old - nv;
        if (x + 1 < LOCK_W) gray[idx + 1] += err * (7 / 16);
        if (y + 1 < LOCK_VISIBLE_H) {
          const next = idx + LOCK_W;
          if (x > 0) gray[next - 1] += err * (3 / 16);
          gray[next] += err * (5 / 16);
          if (x + 1 < LOCK_W) gray[next + 1] += err * (1 / 16);
        }
      }
    }
  } else if (mode === 'bayer') {
    for (let y = 0; y < LOCK_VISIBLE_H; y++) {
      const row = y * LOCK_W;
      const byRow = (y & 3) << 2;
      for (let x = 0; x < LOCK_W; x++) {
        const th = BAYER_4X4[byRow | (x & 3)] * 16 - 8;
        isBlack[row + x] = gray[row + x] < th ? 1 : 0;
      }
    }
  } else {
    for (let i = 0; i < count; i++) {
      isBlack[i] = gray[i] < 128 ? 1 : 0;
    }
  }

  const previewRgba = new Uint8ClampedArray(count * 4);
  const payload = new Uint8Array(LOCK_IMAGE_BYTES);
  for (let y = 0; y < LOCK_VISIBLE_H; y++) {
    const sy = y + LOCK_Y_OFFSET;
    const bandBase = (sy >> 3) * LOCK_W;
    const bitMask = 1 << (sy & 7);
    const row = y * LOCK_W;
    for (let x = 0; x < LOCK_W; x++) {
      const pOff = (row + x) * 4;
      if (isBlack[row + x]) {
        previewRgba[pOff] = 0x14;
        previewRgba[pOff + 1] = 0x14;
        previewRgba[pOff + 2] = 0x14;
        previewRgba[pOff + 3] = 0xFF;
        payload[bandBase + x] |= bitMask;
      } else {
        previewRgba[pOff] = 0xFA;
        previewRgba[pOff + 1] = 0xFA;
        previewRgba[pOff + 2] = 0xF7;
        previewRgba[pOff + 3] = 0xFF;
      }
    }
  }

  return { previewRgba, payload };
}

const workCanvas = typeof document !== 'undefined' ? document.createElement('canvas') : null;
if (workCanvas) {
  workCanvas.width = LOCK_W;
  workCanvas.height = LOCK_VISIBLE_H;
}

export function renderLockImage(source, params) {
  const ctx = workCanvas.getContext('2d', { willReadFrequently: true });
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, LOCK_W, LOCK_VISIBLE_H);

  const scale = logicalScale(source.width, source.height, params);
  ctx.save();
  ctx.translate(LOCK_W / 2 + params.offsetX, LOCK_VISIBLE_H / 2 + params.offsetY);
  ctx.scale(scale, scale);
  if (params.rotation) {
    ctx.rotate((params.rotation * Math.PI) / 180);
  }
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(source, -source.width / 2, -source.height / 2);
  ctx.restore();

  const imgData = ctx.getImageData(0, 0, LOCK_W, LOCK_VISIBLE_H);
  const { previewRgba, payload } = ditherAndPackLockPixels(imgData.data, params);
  const preview = new ImageData(previewRgba, LOCK_W, LOCK_VISIBLE_H);
  return { preview, payload };
}

export async function loadImageSource(file) {
  const url = URL.createObjectURL(file);
  try {
    let source;
    if (typeof createImageBitmap === 'function') {
      try {
        source = await createImageBitmap(file, { imageOrientation: 'from-image' });
      } catch {
        source = null;
      }
    }
    if (!source) {
      source = await new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = () => reject(new Error('图片格式不支持'));
        img.src = url;
      });
    }
    const longest = Math.max(source.width, source.height);
    if (longest <= 1600) {
      return source;
    }
    const ratio = 1600 / longest;
    const tw = Math.max(1, Math.round(source.width * ratio));
    const th = Math.max(1, Math.round(source.height * ratio));
    const c = document.createElement('canvas');
    c.width = tw;
    c.height = th;
    c.getContext('2d').drawImage(source, 0, 0, tw, th);
    if (typeof source.close === 'function') source.close();
    return c;
  } finally {
    URL.revokeObjectURL(url);
  }
}
