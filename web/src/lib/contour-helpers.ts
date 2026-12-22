/**
 * 等值线渲染的纯数学部分（无 canvas 依赖，方便在 Node 里单测）。
 *
 * 数据约定：/api/field 的 values 是「行 0 = 最南、列 0 = 最西」。
 * 这里统一先转成「行 0 = 最北（canvas 顶部）」的 Float64Array，缺测写 NaN。
 */

/** 重采样后的浮点高度场边长上限 */
export const FIELD_GRID_RES = 512;

/** 等值线级别数上限（契约要求 ≤24） */
export const MAX_CONTOUR_LEVELS = 24;

export interface FieldGrid {
  /** 宽（列数） */
  width: number;
  /** 高（行数，行 0 = 最北） */
  height: number;
  /** 高度场，长度 = width*height，NaN = 无数据 */
  data: Float64Array;
  /** 原始网格里有效格点数 */
  valid: number;
}

function toNum(v: unknown): number {
  if (typeof v === 'number') return Number.isFinite(v) ? v : NaN;
  if (typeof v === 'string' && v.trim() !== '' && v.trim() !== '-') {
    const n = Number(v);
    return Number.isFinite(n) ? n : NaN;
  }
  return NaN;
}

/**
 * 把原始 nx×ny 网格读成浮点场并翻转成「行 0 = 最北」。
 */
export function readFieldGrid(
  values: Array<Array<number | null>> | undefined,
  nx: number,
  ny: number,
): FieldGrid {
  const w = Math.max(1, nx);
  const h = Math.max(1, ny);
  const data = new Float64Array(w * h).fill(NaN);
  let valid = 0;
  for (let row = 0; row < h; row++) {
    const line = values?.[row] ?? [];
    const cy = h - 1 - row;
    for (let col = 0; col < w; col++) {
      const v = toNum(line[col]);
      if (Number.isFinite(v)) {
        data[cy * w + col] = v;
        valid += 1;
      }
    }
  }
  return { width: w, height: h, data, valid };
}

/**
 * 用反距离加权（IDW）补齐缺测格。整块都无数据返回 false。
 * 扫描半径逐圈扩大，最多到整幅图；权重 1/d²。
 */
export function fillMissingGrid(grid: FieldGrid): boolean {
  const { width: w, height: h, data } = grid;
  if (grid.valid === 0) return false;
  if (grid.valid === w * h) return true;

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = y * w + x;
      if (!Number.isNaN(data[idx])) continue;
      let sw = 0;
      let sv = 0;
      let found = false;
      const maxR = Math.max(w, h);
      for (let r = 1; r <= maxR && !found; r++) {
        // 只扫该半径的「环」，避免重复累加近处点
        for (let dy = -r; dy <= r; dy++) {
          const yy = y + dy;
          if (yy < 0 || yy >= h) continue;
          const edgeRow = dy === -r || dy === r;
          for (let dx = -r; dx <= r; dx += edgeRow ? 1 : 2 * r) {
            const xx = x + dx;
            if (xx < 0 || xx >= w) continue;
            const nv = data[yy * w + xx];
            if (Number.isNaN(nv)) continue;
            const d2 = dx * dx + dy * dy;
            const wt = 1 / (d2 === 0 ? 0.25 : d2);
            sw += wt;
            sv += wt * nv;
            found = true;
          }
        }
        if (found) break;
      }
      data[idx] = found && sw > 0 ? sv / sw : data[idx];
    }
  }

  // 极端情况下仍可能有 NaN（理论上不会），兜底取全局均值
  let sum = 0;
  let n = 0;
  for (let i = 0; i < data.length; i++) {
    if (!Number.isNaN(data[i])) {
      sum += data[i];
      n += 1;
    }
  }
  const mean = n > 0 ? sum / n : 0;
  for (let i = 0; i < data.length; i++) {
    if (Number.isNaN(data[i])) data[i] = mean;
  }
  return true;
}

/**
 * 双线性插值重采样到 targetW × targetH。
 * 原始格点视作格心（x → (i+0.5)/nx），边缘外做 clamp。
 */
export function resampleBilinear(
  grid: FieldGrid,
  targetW: number,
  targetH: number,
): Float64Array {
  const { width: w, height: h, data } = grid;
  const out = new Float64Array(targetW * targetH);
  if (w === 1 && h === 1) {
    out.fill(data[0]);
    return out;
  }
  for (let y = 0; y < targetH; y++) {
    const gy = ((y + 0.5) / targetH) * h - 0.5;
    const y0 = Math.max(0, Math.min(h - 1, Math.floor(gy)));
    const y1 = Math.min(h - 1, y0 + 1);
    const fy = Math.max(0, Math.min(1, gy - y0));
    for (let x = 0; x < targetW; x++) {
      const gx = ((x + 0.5) / targetW) * w - 0.5;
      const x0 = Math.max(0, Math.min(w - 1, Math.floor(gx)));
      const x1 = Math.min(w - 1, x0 + 1);
      const fx = Math.max(0, Math.min(1, gx - x0));
      const v00 = data[y0 * w + x0];
      const v10 = data[y0 * w + x1];
      const v01 = data[y1 * w + x0];
      const v11 = data[y1 * w + x1];
      const top = v00 + (v10 - v00) * fx;
      const bottom = v01 + (v11 - v01) * fx;
      out[y * targetW + x] = top + (bottom - top) * fy;
    }
  }
  return out;
}

/** 按 bbox 长宽比决定贴图尺寸：长边 2048，短边等比且不小于 256 */
export function textureSizeForBbox(
  bbox: [number, number, number, number],
  longSide = 2048,
): { width: number; height: number } {
  const lonSpan = Math.abs(bbox[2] - bbox[0]) || 1;
  const latSpan = Math.abs(bbox[3] - bbox[1]) || 1;
  if (lonSpan >= latSpan) {
    return {
      width: longSide,
      height: Math.max(256, Math.round((longSide * latSpan) / lonSpan)),
    };
  }
  return {
    width: Math.max(256, Math.round((longSide * lonSpan) / latSpan)),
    height: longSide,
  };
}

/**
 * 生成等值线级别：对齐 interval 的整数倍，落在 [min, max] 内，
 * 级别数不在 3..24 时自动折半/加倍间隔。
 */
export function buildContourLevels(
  min: number,
  max: number,
  baseInterval: number,
): { levels: number[]; interval: number } {
  let interval = Math.abs(baseInterval) || 1;
  let levels: number[] = [];
  for (let attempt = 0; attempt < 12; attempt++) {
    const first = Math.ceil(min / interval - 1e-9);
    const last = Math.floor(max / interval + 1e-9);
    levels = [];
    // 防止极端间隔导致死循环
    if (last - first <= 2000) {
      for (let i = first; i <= last; i++) {
        levels.push(Math.round(i * interval * 1e6) / 1e6);
      }
    }
    if (levels.length >= 3 && levels.length <= MAX_CONTOUR_LEVELS) break;
    interval = levels.length < 3 ? interval / 2 : interval * 2;
    if (interval < 1e-4) break;
  }
  return { levels, interval };
}

/** 一条线段：[x1, y1, x2, y2]（网格坐标） */
export type ContourSegment = [number, number, number, number];

/**
 * Marching Squares 单级别提线。返回网格坐标下的线段列表。
 */
export function marchingSquares(
  field: Float64Array,
  w: number,
  h: number,
  level: number,
): ContourSegment[] {
  const segs: ContourSegment[] = [];

  for (let y = 0; y < h - 1; y++) {
    for (let x = 0; x < w - 1; x++) {
      const tl = field[y * w + x];
      const tr = field[y * w + x + 1];
      const br = field[(y + 1) * w + x + 1];
      const bl = field[(y + 1) * w + x];

      let idx = 0;
      if (tl >= level) idx |= 8;
      if (tr >= level) idx |= 4;
      if (br >= level) idx |= 2;
      if (bl >= level) idx |= 1;
      if (idx === 0 || idx === 15) continue;

      const lerp = (a: number, b: number) => {
        const d = b - a;
        if (Math.abs(d) < 1e-12) return 0.5;
        const t = (level - a) / d;
        return t < 0 ? 0 : t > 1 ? 1 : t;
      };

      const T: [number, number] = [x + lerp(tl, tr), y];
      const R: [number, number] = [x + 1, y + lerp(tr, br)];
      const B: [number, number] = [x + lerp(bl, br), y + 1];
      const L: [number, number] = [x, y + lerp(tl, bl)];

      const push = (a: [number, number], b: [number, number]) => {
        segs.push([a[0], a[1], b[0], b[1]]);
      };

      switch (idx) {
        case 1:
        case 14:
          push(L, B);
          break;
        case 2:
        case 13:
          push(B, R);
          break;
        case 3:
        case 12:
          push(L, R);
          break;
        case 4:
        case 11:
          push(T, R);
          break;
        case 6:
        case 9:
          push(T, B);
          break;
        case 7:
        case 8:
          push(T, L);
          break;
        case 5: {
          // 鞍点：tr + bl 在内部
          const center = (tl + tr + br + bl) / 4;
          if (center >= level) {
            push(T, R);
            push(B, L);
          } else {
            push(T, L);
            push(B, R);
          }
          break;
        }
        case 10: {
          // 鞍点：tl + br 在内部
          const center = (tl + tr + br + bl) / 4;
          if (center >= level) {
            push(T, L);
            push(B, R);
          } else {
            push(T, R);
            push(B, L);
          }
          break;
        }
        default:
          break;
      }
    }
  }
  return segs;
}

/** 场的最小/最大值 */
export function gridRange(field: Float64Array): [number, number] {
  let min = Infinity;
  let max = -Infinity;
  for (let i = 0; i < field.length; i++) {
    const v = field[i];
    if (!Number.isFinite(v)) continue;
    if (v < min) min = v;
    if (v > max) max = v;
  }
  if (!Number.isFinite(min) || !Number.isFinite(max)) return [0, 0];
  return [min, max];
}
