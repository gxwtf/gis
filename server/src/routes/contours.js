// GET /api/contours/{z}/{x}/{y}.png —— 基于服务器 DEM 实时渲染全球等高线瓦片。
// 墨卡托 XYZ 瓦片（与 Cesium UrlTemplateImageryProvider 一致），256x256 透明 PNG。
// 等高距随缩放变化；主曲线（每 5 条）加粗；海面以下用稀疏蓝色等深线。
import { Router } from 'express';
import { deflateSync } from 'node:zlib';
import { getDem, sampleDem, demStatus } from '../lib/dem.js';

const TILE = 256;
const MAX_LEVEL = 11;
const CACHE_MAX = 1024;
const cache = new Map(); // "z/x/y" -> Buffer

/* ---------------- 极简 PNG 编码（RGBA 8bit） ---------------- */
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const t = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
  return Buffer.concat([len, t, data, crc]);
}

function encodePng(width, height, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0; // filter none
    Buffer.from(rgba.buffer, rgba.byteOffset + y * stride, stride).copy(raw, y * (stride + 1) + 1);
  }
  const idat = deflateSync(raw, { level: 6 });
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

const BLANK_PNG = encodePng(1, 1, new Uint8Array(4));

/* ---------------- 抗锯齿线段绘制 ---------------- */
function blendPixel(buf, x, y, r, g, b, alpha) {
  if (x < 0 || y < 0 || x >= TILE || y >= TILE) return;
  const i = (y * TILE + x) * 4;
  const da = buf[i + 3] / 255;
  const sa = alpha;
  const outA = sa + da * (1 - sa);
  if (outA <= 0) return;
  const dr = buf[i] / 255;
  const dg = buf[i + 1] / 255;
  const db = buf[i + 2] / 255;
  buf[i] = Math.round(((r / 255) * sa + dr * da * (1 - sa)) / outA * 255);
  buf[i + 1] = Math.round(((g / 255) * sa + dg * da * (1 - sa)) / outA * 255);
  buf[i + 2] = Math.round(((b / 255) * sa + db * da * (1 - sa)) / outA * 255);
  buf[i + 3] = Math.round(outA * 255);
}

function drawSegment(buf, x0, y0, x1, y1, color, width) {
  const [r, g, b, a] = color;
  const hw = width / 2;
  const pad = hw + 0.75;
  const minX = Math.max(0, Math.floor(Math.min(x0, x1) - pad));
  const maxX = Math.min(TILE - 1, Math.ceil(Math.max(x0, x1) + pad));
  const minY = Math.max(0, Math.floor(Math.min(y0, y1) - pad));
  const maxY = Math.min(TILE - 1, Math.ceil(Math.max(y0, y1) + pad));
  const dx = x1 - x0;
  const dy = y1 - y0;
  const len2 = dx * dx + dy * dy;
  for (let y = minY; y <= maxY; y += 1) {
    const py = y + 0.5;
    for (let x = minX; x <= maxX; x += 1) {
      const px = x + 0.5;
      let t = 0;
      if (len2 > 1e-9) {
        t = ((px - x0) * dx + (py - y0) * dy) / len2;
        t = t < 0 ? 0 : t > 1 ? 1 : t;
      }
      const cx = x0 + dx * t;
      const cy = y0 + dy * t;
      const dist = Math.hypot(px - cx, py - cy);
      const cov = Math.max(0, Math.min(1, hw + 0.5 - dist));
      if (cov > 0) blendPixel(buf, x, y, r, g, b, a * cov);
    }
  }
}

/* ---------------- Marching Squares ---------------- */
const COLORS = {
  landMinor: [92, 64, 38, 0.34],
  landMajor: [68, 42, 20, 0.68],
  seaMinor: [60, 108, 170, 0.22],
  seaMajor: [40, 84, 150, 0.42],
};

function intervalForZoom(z) {
  if (z <= 5) return 2000;
  if (z <= 7) return 1000;
  if (z <= 9) return 500;
  if (z === 10) return 250;
  return 200; // z11：200 米，兼顾 1 弧分 DEM 精度与可读性
}

function contourLevels(min, max, interval, z) {
  const levels = [];
  // 陆地：interval 的整数倍，跳过 0
  const firstLand = Math.max(interval, Math.ceil(min / interval) * interval);
  for (let lv = firstLand; lv <= max; lv += interval) {
    if (lv !== 0) levels.push({ level: lv, sea: false, interval });
  }
  // 海洋：更稀疏（5*interval），避免开阔大洋上线条过密
  const seaInterval = interval * 5;
  const lo = Math.min(min, 0);
  const hi = Math.min(max, -seaInterval);
  for (let lv = Math.ceil(lo / seaInterval) * seaInterval; lv <= hi; lv += seaInterval) {
    if (lv !== 0) levels.push({ level: lv, sea: true, interval: seaInterval });
  }
  return levels;
}

function renderContours(elev, min, max, z, buf) {
  const levels = contourLevels(min, max, intervalForZoom(z), z);
  const S = TILE;
  for (const { level, sea, interval } of levels) {
    const majorEvery = 5;
    const major = Math.abs(level % (interval * majorEvery)) < interval * 0.01;
    const color = sea ? (major ? COLORS.seaMajor : COLORS.seaMinor) : (major ? COLORS.landMajor : COLORS.landMinor);
    const width = sea ? (major ? 1.1 : 0.6) : (major ? 1.3 : 0.7);

    const lerp = (a, b) => {
      const d = b - a;
      if (Math.abs(d) < 1e-9) return 0.5;
      const t = (level - a) / d;
      return t < 0 ? 0 : t > 1 ? 1 : t;
    };
    const seg = (x0, y0, x1, y1) => {
      drawSegment(buf, x0 + 0.5, y0 + 0.5, x1 + 0.5, y1 + 0.5, color, width);
    };

    for (let y = 0; y < S - 1; y += 1) {
      const row = y * S;
      const next = (y + 1) * S;
      for (let x = 0; x < S - 1; x += 1) {
        const tl = elev[row + x];
        const tr = elev[row + x + 1];
        const bl = elev[next + x];
        const br = elev[next + x + 1];
        let idx = 0;
        if (tl >= level) idx |= 8;
        if (tr >= level) idx |= 4;
        if (br >= level) idx |= 2;
        if (bl >= level) idx |= 1;
        if (idx === 0 || idx === 15) continue;

        const T = [x + lerp(tl, tr), y];
        const R = [x + 1, y + lerp(tr, br)];
        const B = [x + lerp(bl, br), y + 1];
        const L = [x, y + lerp(tl, bl)];

        switch (idx) {
          case 1: case 14: seg(L[0], L[1], B[0], B[1]); break;
          case 2: case 13: seg(B[0], B[1], R[0], R[1]); break;
          case 3: case 12: seg(L[0], L[1], R[0], R[1]); break;
          case 4: case 11: seg(T[0], T[1], R[0], R[1]); break;
          case 6: case 9: seg(T[0], T[1], B[0], B[1]); break;
          case 7: case 8: seg(T[0], T[1], L[0], L[1]); break;
          case 5: {
            const center = (tl + tr + br + bl) / 4;
            if (center >= level) { seg(T[0], T[1], R[0], R[1]); seg(B[0], B[1], L[0], L[1]); }
            else { seg(T[0], T[1], L[0], L[1]); seg(B[0], B[1], R[0], R[1]); }
            break;
          }
          case 10: {
            const center = (tl + tr + br + bl) / 4;
            if (center >= level) { seg(T[0], T[1], L[0], L[1]); seg(B[0], B[1], R[0], R[1]); }
            else { seg(T[0], T[1], R[0], R[1]); seg(B[0], B[1], L[0], L[1]); }
            break;
          }
          default: break;
        }
      }
    }
  }
}

function lonForPixel(z, x, px) {
  const n = 2 ** z;
  return ((x + px / TILE) / n) * 360 - 180;
}

function latForPixel(z, y, py) {
  const n = 2 ** z;
  const worldY = (y + py / TILE) / n;
  const merc = Math.PI * (1 - 2 * worldY);
  return (Math.atan(Math.sinh(merc)) * 180) / Math.PI;
}

async function renderTile(z, x, y) {
  if (z > MAX_LEVEL) return BLANK_PNG;
  if (x < 0 || y < 0 || x >= 2 ** z || y >= 2 ** z) return BLANK_PNG;
  const key = `${z}/${x}/${y}`;
  const hit = cache.get(key);
  if (hit) {
    cache.delete(key);
    cache.set(key, hit);
    return hit;
  }
  const dem = await getDem();
  const elev = new Float32Array(TILE * TILE);
  let min = Infinity;
  let max = -Infinity;
  for (let j = 0; j < TILE; j += 1) {
    const lat = latForPixel(z, y, j + 0.5);
    for (let i = 0; i < TILE; i += 1) {
      const lon = lonForPixel(z, x, i + 0.5);
      const v = sampleDem(dem, lon, lat);
      elev[j * TILE + i] = v;
      if (v < min) min = v;
      if (v > max) max = v;
    }
  }
  let png = BLANK_PNG;
  if (Number.isFinite(min) && Number.isFinite(max) && max - min > 0) {
    const rgba = new Uint8Array(TILE * TILE * 4);
    renderContours(elev, min, max, z, rgba);
    let any = false;
    for (let i = 3; i < rgba.length; i += 4) {
      if (rgba[i] !== 0) { any = true; break; }
    }
    if (any) png = encodePng(TILE, TILE, rgba);
  }
  cache.set(key, png);
  while (cache.size > CACHE_MAX) {
    const oldest = cache.keys().next().value;
    cache.delete(oldest);
  }
  return png;
}

const router = Router();

router.get('/meta', (req, res) => {
  res.ok({
    status: demStatus(),
    maxLevel: MAX_LEVEL,
    tileSize: TILE,
    source: 'GMT earth_relief_01m_g (SRTM15+ v2.7)',
  });
});

router.get(/^\/(\d+)\/(\d+)\/(\d+)\.png$/, async (req, res, next) => {
  try {
    const z = Number(req.params[0]);
    const x = Number(req.params[1]);
    const y = Number(req.params[2]);
    if (![z, x, y].every(Number.isInteger) || z < 0 || z > 22 || x < 0 || y < 0) {
      return res.fail(400, 'BAD_REQUEST', '瓦片坐标非法');
    }
    const png = await renderTile(z, x, y);
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'public, max-age=604800');
    return res.send(png);
  } catch (err) {
    if (demStatus().error) {
      return res.fail(503, 'DEM_UNAVAILABLE', `地形数据不可用：${demStatus().error}`);
    }
    return next(err);
  }
});

export default router;
