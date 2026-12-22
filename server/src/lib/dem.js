// 全球 DEM（GMT earth_relief_01m_g）读取与双线性采样。
// 二进制网格惰性加载：只有第一次请求等高线时才读入内存（约 466MB）。
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DATA_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../data/dem');
export const DEM_BIN = path.join(DATA_DIR, 'earth_relief_01m.bin');
export const DEM_META = path.join(DATA_DIR, 'meta.json');

let demPromise = null;
let demState = { loaded: false, error: null };

export function demAvailable() {
  return existsSync(DEM_BIN) && existsSync(DEM_META);
}

export function demStatus() {
  return {
    available: demAvailable(),
    loaded: demState.loaded,
    error: demState.error,
  };
}

export async function getDem() {
  if (!demPromise) {
    demState.error = null;
    demPromise = (async () => {
      const meta = JSON.parse(await readFile(DEM_META, 'utf8'));
      const buf = await readFile(DEM_BIN);
      const expected = meta.width * meta.height * 2;
      if (buf.length !== expected) {
        throw new Error(`DEM 文件大小不符：${buf.length} != ${expected}`);
      }
      const grid = new Int16Array(buf.buffer, buf.byteOffset, meta.width * meta.height);
      demState.loaded = true;
      return { meta, grid, buffer: buf };
    })().catch((err) => {
      demState.error = String(err?.message || err);
      demPromise = null;
      throw err;
    });
  }
  return demPromise;
}

/** 双线性采样，返回海拔（米）。lon 自动回绕，lat 夹到 ±90。 */
export function sampleDem(dem, lon, lat) {
  const { meta, grid } = dem;
  const W = meta.width;
  const H = meta.height;
  let l = ((lon + 180) % 360 + 360) % 360 - 180;
  if (lon === 180) l = 180;
  const la = Math.max(-90, Math.min(90, lat));
  let fx = (l - meta.west) / meta.stepDeg;
  let fy = (meta.north - la) / meta.stepDeg;
  if (!Number.isFinite(fx)) fx = 0;
  if (!Number.isFinite(fy)) fy = 0;
  fx = Math.max(0, Math.min(W - 1, fx));
  fy = Math.max(0, Math.min(H - 1, fy));
  const x0 = Math.floor(fx);
  const y0 = Math.floor(fy);
  const x1 = Math.min(W - 1, x0 + 1);
  const y1 = Math.min(H - 1, y0 + 1);
  const tx = fx - x0;
  const ty = fy - y0;
  const v00 = grid[y0 * W + x0];
  const v10 = grid[y0 * W + x1];
  const v01 = grid[y1 * W + x0];
  const v11 = grid[y1 * W + x1];
  const top = v00 + (v10 - v00) * tx;
  const bottom = v01 + (v11 - v01) * tx;
  const raw = top + (bottom - top) * ty;
  return raw * (meta.elevationScale ?? 0.5);
}
