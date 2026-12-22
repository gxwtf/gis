/**
 * 气象场贴图渲染（契约 v1.3 G / I-2 / I-3）。
 *
 * 流程：
 *  1. 先画 nx × ny 的「一像素一格」小 canvas：按色阶着色，缺测（null / NaN）写 alpha=0；
 *  2. 再 drawImage 放大到 nx*8 × ny*8（imageSmoothingEnabled=true）得到平滑贴图；
 *  3. 风场额外在同一张大图上画箭头（u/v → 角度 atan2(u, v)，长度 ∝ 风速）。
 * 返回 dataURL，交给 SingleTileImageryProvider 贴到 bbox 对应的 rectangle。
 */

import type { FieldData } from './types';
import { getScale, scaleColor, type ColorScale } from './scales';
import {
  FIELD_GRID_RES,
  buildContourLevels,
  fillMissingGrid,
  gridRange,
  marchingSquares,
  readFieldGrid,
  resampleBilinear,
  textureSizeForBbox,
  type ContourSegment,
} from './contour-helpers';

/* ------------------------------------------------------------------ *
 * v1.7 渲染模式：四档、运行时可变、多图层自动降级
 * ------------------------------------------------------------------ */

/** 气象场渲染模式（四选） */
export type FieldRenderMode = 'layered' | 'contour' | 'lines' | 'fill';

/**
 *  - 'layered'（默认）：分层设色 —— 离散色带 α0.42 + 等值线
 *  - 'contour'：等值线 —— 连续渐变 α0.15 + 等值线
 *  - 'lines'：纯等值线 —— 无填充，只有线 + 数值标注（多图层叠加时用）
 *  - 'fill'：渐变色斑 —— 连续渐变 α0.6，无线
 */
export const FIELD_MODE_IDS: FieldRenderMode[] = ['layered', 'contour', 'lines', 'fill'];

export interface FieldModeMeta {
  id: FieldRenderMode;
  /** 分段控件里的短名（4 个并排要短） */
  short: string;
  /** 图例 / 说明里的全名 */
  label: string;
  fill: 'band' | 'gradient' | 'none';
  lines: boolean;
}

export const FIELD_MODES: FieldModeMeta[] = [
  { id: 'layered', short: '分层', label: '分层设色', fill: 'band', lines: true },
  { id: 'contour', short: '等值线', label: '等值线（淡填充）', fill: 'gradient', lines: true },
  { id: 'lines', short: '纯线', label: '纯等值线', fill: 'none', lines: true },
  { id: 'fill', short: '渐变', label: '渐变色斑', fill: 'gradient', lines: false },
];

export const FIELD_MODE_KEY = 'gxgis.field.mode';
export const FIELD_MODE_PINNED_KEY = 'gxgis.field.modePinned';

/** 开机默认：分层设色 */
export const FIELD_MODE_DEFAULT: FieldRenderMode = 'layered';

export function fieldModeMeta(id: FieldRenderMode): FieldModeMeta {
  return FIELD_MODES.find((m) => m.id === id) ?? FIELD_MODES[0];
}

export function isFieldRenderMode(v: unknown): v is FieldRenderMode {
  return typeof v === 'string' && (FIELD_MODE_IDS as string[]).includes(v);
}

/** localStorage 读（Node 单测里没有 window，静默降级；隐私模式同理） */
function readPrefString(key: string): string | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writePrefString(key: string, value: string | null): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    if (value === null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, value);
  } catch {
    /* 隐私模式：静默忽略 */
  }
}

/** 当前模式（运行时可变；开机从 localStorage 恢复，缺省 layered） */
let currentMode: FieldRenderMode = (() => {
  const v = readPrefString(FIELD_MODE_KEY);
  return isFieldRenderMode(v) ? v : FIELD_MODE_DEFAULT;
})();

/** 用户手动改过 → pin，不再自动降级 */
let currentPinned = readPrefString(FIELD_MODE_PINNED_KEY) === '1';

export function getFieldRenderMode(): FieldRenderMode {
  return currentMode;
}

export function isFieldModePinned(): boolean {
  return currentPinned;
}

/**
 * 自动档：≥2 个气象场图层同时打开 → 纯等值线（叠加时分层设色会糊成一片），
 * 降到 1 个 → 分层设色。
 */
export function autoFieldMode(openFieldLayers: number): FieldRenderMode {
  return openFieldLayers >= 2 ? 'lines' : FIELD_MODE_DEFAULT;
}

/** 手动切换（默认同时 pin，之后不再自动切） */
export function setFieldRenderMode(
  mode: FieldRenderMode,
  opts: { pinned?: boolean } = {},
): FieldRenderMode {
  currentMode = mode;
  writePrefString(FIELD_MODE_KEY, mode);
  if (opts.pinned !== false) {
    currentPinned = true;
    writePrefString(FIELD_MODE_PINNED_KEY, '1');
  }
  return currentMode;
}

/** 「自动」小开关：true=重新 pin；false=解除 pin 并按当前图层数重算 */
export function setFieldModePinned(next: boolean, openFieldLayers = 0): FieldRenderMode {
  currentPinned = next;
  writePrefString(FIELD_MODE_PINNED_KEY, next ? '1' : null);
  if (!next) {
    currentMode = autoFieldMode(openFieldLayers);
    writePrefString(FIELD_MODE_KEY, currentMode);
  }
  return currentMode;
}

/** 图层开关变化后同步：未 pin 时跟随自动档（返回当前生效模式） */
export function syncAutoFieldMode(openFieldLayers: number): FieldRenderMode {
  if (!currentPinned) {
    const next = autoFieldMode(openFieldLayers);
    if (next !== currentMode) {
      currentMode = next;
      writePrefString(FIELD_MODE_KEY, next);
    }
  }
  return currentMode;
}

/** 小图 → 大图的放大倍数（契约建议 ~4 倍，这里用 8 让箭头有足够像素） */
export const FIELD_PIXEL_SCALE = 8;

/** 风场箭头间隔：每 3 格一支 */
export const ARROW_EVERY = 3;

/** 箭头长度归一用的最大风速 */
const ARROW_MAX_SPEED = 25;

/** 贴图整体不透明度（0..255）：留一点底图可见，避免「盖死地球」 */
const FIELD_ALPHA = 232;

const ARROW_INK = 'rgba(26, 34, 44, 0.62)';
const ARROW_HALO = 'rgba(255, 255, 255, 0.34)';

function num(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  // 后端若偶尔给字符串数字，宽容处理；其它（"-"、null）视为缺测
  if (typeof v === 'string' && v.trim() !== '' && v.trim() !== '-') {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

export interface FieldRenderResult {
  canvas: HTMLCanvasElement;
  /** 实际画到贴图上的格点数 / 缺测格点数（排障用） */
  painted: number;
  missing: number;
}

/**
 * 渲染气象场贴图。
 * @param field /api/field 的 data
 * @param legendId 色阶 id（图层目录的 legend，未给则退回 field.var）
 */
export function renderField(field: FieldData, legendId?: string): FieldRenderResult {
  const nx = Math.max(1, Math.floor(field.nx || field.values?.[0]?.length || 0));
  const ny = Math.max(1, Math.floor(field.ny || field.values?.length || 0));
  const scale: ColorScale = getScale(legendId) ?? getScale(String(field.var)) ?? getScale('temp')!;

  // ---- 1) 逐格着色（小图） ----
  const small = document.createElement('canvas');
  small.width = nx;
  small.height = ny;
  const sctx = small.getContext('2d');
  if (!sctx) throw new Error('无法创建绘图上下文');
  const img = sctx.createImageData(nx, ny);
  let painted = 0;
  let missing = 0;

  for (let row = 0; row < ny; row++) {
    const line = field.values?.[row] ?? [];
    // 行 0 = 最南 → canvas 最上面一行是最北，所以纵向翻转
    const cy = ny - 1 - row;
    for (let col = 0; col < nx; col++) {
      const v = num(line[col]);
      const i = (cy * nx + col) * 4;
      if (v === null) {
        // 缺测：完全透明，绝不画成 0（否则西伯利亚会冒出一片 0°C 的假色块）
        img.data[i] = 0;
        img.data[i + 1] = 0;
        img.data[i + 2] = 0;
        img.data[i + 3] = 0;
        missing += 1;
        continue;
      }
      const [r, g, b] = scaleColor(scale, v);
      img.data[i] = r;
      img.data[i + 1] = g;
      img.data[i + 2] = b;
      img.data[i + 3] = FIELD_ALPHA;
      painted += 1;
    }
  }
  sctx.putImageData(img, 0, 0);

  // ---- 2) 平滑放大 ----
  const big = document.createElement('canvas');
  big.width = nx * FIELD_PIXEL_SCALE;
  big.height = ny * FIELD_PIXEL_SCALE;
  const ctx = big.getContext('2d');
  if (!ctx) throw new Error('无法创建绘图上下文');
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(small, 0, 0, small.width, small.height, 0, 0, big.width, big.height);

  // ---- 3) 风场箭头 ----
  if (field.u && field.v) {
    drawArrows(ctx, field, nx, ny);
  }

  return { canvas: big, painted, missing };
}

export function renderFieldTexture(field: FieldData, legendId?: string): string {
  return renderField(field, legendId).canvas.toDataURL('image/png');
}

/** 每 ARROW_EVERY 格一支箭头；角度 atan2(u, v)，长度 ∝ 风速 */
function drawArrows(ctx: CanvasRenderingContext2D, field: FieldData, nx: number, ny: number) {
  const S = FIELD_PIXEL_SCALE;
  const cell = ARROW_EVERY * S;
  const maxLen = cell * 0.82;
  const minLen = maxLen * 0.32;

  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  // 两遍描边：先浅色描边做「光晕」，深灰箭头压在深蓝/深红的贴图上仍然看得见
  for (const pass of [0, 1] as const) {
    ctx.strokeStyle = pass === 0 ? ARROW_HALO : ARROW_INK;
    ctx.lineWidth = pass === 0 ? 3 : 1.5;

    for (let row = ARROW_EVERY >> 1; row < ny; row += ARROW_EVERY) {
      const uLine = field.u?.[row] ?? [];
      const vLine = field.v?.[row] ?? [];
      const valLine = field.values?.[row] ?? [];
      for (let col = ARROW_EVERY >> 1; col < nx; col += ARROW_EVERY) {
        const u = num(uLine[col]);
        const v = num(vLine[col]);
        if (u === null || v === null) continue;
        if (num(valLine[col]) === null) continue; // 缺测格不画箭头

        const speed = Math.hypot(u, v);
        const t = Math.min(1, Math.sqrt(speed / ARROW_MAX_SPEED));
        const len = minLen + (maxLen - minLen) * t;
        // 格点中心（纵向同样要翻转）
        const x = (col + 0.5) * S;
        const y = (ny - 1 - row + 0.5) * S;
        const ang = Math.atan2(u, v); // 东向 u、北向 v；canvas rotate 后箭头指向 -y（正北）

        ctx.save();
        ctx.translate(x, y);
        ctx.rotate(ang);
        const half = len / 2;
        const head = Math.max(2.5, len * 0.36);
        ctx.beginPath();
        ctx.moveTo(0, half);
        ctx.lineTo(0, -half);
        ctx.moveTo(0, -half);
        ctx.lineTo(-head * 0.52, -half + head);
        ctx.moveTo(0, -half);
        ctx.lineTo(head * 0.52, -half + head);
        ctx.stroke();
        ctx.restore();
      }
    }
  }
  ctx.restore();
}

/** 缓存 key：同一 var + 时刻 + 网格 + 色阶就不必重新渲染 */
export function fieldSignature(field: FieldData, legendId?: string): string {
  return [
    field.var,
    field.time,
    `${field.nx}x${field.ny}`,
    field.min,
    field.max,
    legendId ?? '',
  ].join('|');
}

/* ------------------------------------------------------------------ *
 * v1.4 等值线渲染（用户要求：马赛克色块 → 等值线图）
 * ------------------------------------------------------------------ */

/** 各物理量的等值间隔（物理单位） */
const CONTOUR_INTERVAL: Record<string, number> = {
  temp: 4,
  pressure: 4,
  wind: 2,
};

/** 取某 var 的等值间隔；未知 var 兜底 4 */
export function contourIntervalFor(varId: string): number {
  return CONTOUR_INTERVAL[varId] ?? 4;
}

/** 连续渐变填充的透明度（contour ≈0.15：只留一点冷暖感，线才是主角） */
const CONTOUR_FILL_ALPHA = 38;

/** 渐变色斑（fill 档）的透明度（≈0.6：色斑够实） */
const FILL_MODE_ALPHA = 153;

/** 分层设色色带的透明度（≈0.42：色带看得出来，又不至于盖死底图） */
const LAYERED_FILL_ALPHA = 107;

/** 等值线相对宽度（2048 长边下 1.6px） */
const CONTOUR_LINE_WIDTH = 1.6;

/** 纯线档的线宽（略粗一点，没有填充撑场面） */
const LINES_LINE_WIDTH = 1.9;

/** 纯线档的白色衬底描边：每侧 +1px，半透明 */
const LINES_HALO_EXTRA = 2;
const LINES_HALO_INK = 'rgba(255, 255, 255, 0.55)';

/** 等值线颜色 = 同层填充色 × 0.65（压暗 35%）；纯线档不用这个——它没有填充层 */
const CONTOUR_LINE_DARKEN = 0.65;

export interface ContourTexture {
  dataUrl: string;
  /** 实际使用的等值线级别（物理值） */
  levels: number[];
  width: number;
  height: number;
  /** 线段数（排障 / 单测用） */
  segments: number;
  /** 线段端点数（= segments*2） */
  points: number;
  /** 等值间隔 */
  interval: number;
  /** 画上去的文字标注数（排障） */
  labelCount: number;
  /** 分层设色的色带数（= 级别数+1；非 layered 模式为 0） */
  bands: number;
  /** 填充层真正写上的不透明像素数（纯线档为 0） */
  fillPixels: number;
  /** 贴图总像素数（= width × height） */
  pixels: number;
  /** 实际使用的模式（排障 / 单测） */
  mode: FieldRenderMode;
  /** 无数据 */
  empty?: boolean;
}

export interface ContourOptions {
  /** 色阶 id */
  legendId?: string;
  /** 强制贴图尺寸（默认按 bbox 长宽比、长边 2048） */
  width?: number;
  height?: number;
  /** 重采样高度场边长上限（默认 512） */
  resolution?: number;
}

function darker(rgb: [number, number, number], k = 0.6): string {
  return `rgb(${Math.round(rgb[0] * k)}, ${Math.round(rgb[1] * k)}, ${Math.round(rgb[2] * k)})`;
}

/**
 * 色带颜色表：levels.length 条级别线围出 levels.length+1 个色带。
 * 每个色带取「带内代表值」（区间中点，首末带向外扩半个间隔）在色阶上的颜色，
 * 带内纯色——这是分层设色「离散」的关键。
 */
function bandColorTable(
  scale: ColorScale,
  levels: number[],
  interval: number,
): Array<[number, number, number]> {
  const reps: number[] = [];
  for (let i = 0; i < levels.length; i++) {
    reps.push(i === 0 ? levels[0] - interval / 2 : (levels[i - 1] + levels[i]) / 2);
  }
  if (levels.length) reps.push(levels[levels.length - 1] + interval / 2);
  if (!reps.length) reps.push(scale.domain[0]);
  return reps.map((v) => scaleColor(scale, v));
}

/** 值 → 色带序号（= 小于等于该值的级别条数），0 表示低于最低级别 */
function bandIndexFor(levels: number[], v: number): number {
  let i = 0;
  while (i < levels.length && v >= levels[i]) i += 1;
  return i;
}

/**
 * 分层设色的填充：按成品尺寸逐像素双线性采样高度场 → 分类到色带 → 写纯色。
 * 不经过任何平滑放大，所以色带之间是硬边界（不会出现两带之间的过渡色）。
 */
function drawLayeredFill(
  ctx: CanvasRenderingContext2D,
  height4: Float64Array,
  gw: number,
  gh: number,
  W: number,
  H: number,
  bands: Array<[number, number, number]>,
  levels: number[],
): number {
  const img = ctx.createImageData(W, H);
  const data = img.data;
  const sx = gw / W;
  const sy = gh / H;
  let painted = 0;
  for (let y = 0; y < H; y++) {
    const gy = Math.min(gh - 1, Math.max(0, (y + 0.5) * sy - 0.5));
    const y0 = Math.floor(gy);
    const y1 = Math.min(gh - 1, y0 + 1);
    const fy = gy - y0;
    const row0 = y0 * gw;
    const row1 = y1 * gw;
    let o = y * W * 4;
    for (let x = 0; x < W; x++) {
      const gx = Math.min(gw - 1, Math.max(0, (x + 0.5) * sx - 0.5));
      const x0 = Math.floor(gx);
      const x1 = Math.min(gw - 1, x0 + 1);
      const fx = gx - x0;
      const v00 = height4[row0 + x0];
      const v10 = height4[row0 + x1];
      const v01 = height4[row1 + x0];
      const v11 = height4[row1 + x1];
      if (!Number.isFinite(v00) || !Number.isFinite(v10) || !Number.isFinite(v01) || !Number.isFinite(v11)) {
        o += 4;
        continue;
      }
      const top = v00 + (v10 - v00) * fx;
      const bottom = v01 + (v11 - v01) * fx;
      const v = top + (bottom - top) * fy;
      const c = bands[bandIndexFor(levels, v)];
      data[o] = c[0];
      data[o + 1] = c[1];
      data[o + 2] = c[2];
      data[o + 3] = LAYERED_FILL_ALPHA;
      painted += 1;
      o += 4;
    }
  }
  ctx.putImageData(img, 0, 0);
  return painted;
}


/** 空白贴图（整块无数据时用，1×1 全透明，避免把地球刷黑） */
function blankTexture(mode: FieldRenderMode = getFieldRenderMode()): ContourTexture {
  const c = document.createElement('canvas');
  c.width = 1;
  c.height = 1;
  return {
    dataUrl: c.toDataURL('image/png'),
    levels: [],
    width: 1,
    height: 1,
    segments: 0,
    points: 0,
    interval: 0,
    labelCount: 0,
    bands: 0,
    fillPixels: 0,
    pixels: 1,
    mode,
    empty: true,
  };
}

/**
 * 等值线贴图：双线性重采样到 ~512×512 → Marching Squares 提线 → 2048 长边离屏 canvas。
 * 连续渐变淡填充（alpha 0.15）+ 1.6px 等值线 + 每 2~3 条线一个水平数值标注；风场再叠箭头。
 */
export function renderContourTexture(field: FieldData, opts: ContourOptions = {}): ContourTexture {
  return renderIsoTexture(field, opts, 'contour');
}

/**
 * 分层设色贴图：与等值线同一套级别，填充按级别切成离散色带（级内纯色、级间硬边界），
 * 色带 alpha≈0.42；等值线取同层色压暗 35%、1.6px；风场箭头仍压在最上层。
 */
export function renderLayeredTexture(field: FieldData, opts: ContourOptions = {}): ContourTexture {
  return renderIsoTexture(field, opts, 'layered');
}

/**
 * 纯等值线贴图（v1.7 新增）：完全无填充，只有等值线 + 数值标注 +（有 u/v 时）风场箭头。
 * 线色直接用色阶在该级别的颜色（没有填充层可压暗），并加 1px 半透明白色衬底，
 * 保证压在卫星影像 / 等高线底图上都看得清。
 */
export function renderLinesTexture(field: FieldData, opts: ContourOptions = {}): ContourTexture {
  return renderIsoTexture(field, opts, 'lines');
}

/**
 * 渐变色斑贴图（v1.7）：连续渐变、alpha≈0.6、不画等值线（也不跑 Marching Squares）。
 * 风场箭头保留（那是风场自身的标注，不是等值线）。
 */
export function renderFillTexture(field: FieldData, opts: ContourOptions = {}): ContourTexture {
  return renderIsoTexture(field, opts, 'fill');
}

/** 按模式分发（globe 只认这一层，模式在运行时读取） */
export function renderFieldByMode(
  field: FieldData,
  mode: FieldRenderMode = getFieldRenderMode(),
  opts: ContourOptions = {},
): ContourTexture {
  switch (mode) {
    case 'layered':
      return renderLayeredTexture(field, opts);
    case 'contour':
      return renderContourTexture(field, opts);
    case 'lines':
      return renderLinesTexture(field, opts);
    case 'fill':
    default:
      return renderFillTexture(field, opts);
  }
}

/** 四档共用的渲染主体，差别只在填充方式 / 线色 */
function renderIsoTexture(
  field: FieldData,
  opts: ContourOptions,
  mode: FieldRenderMode,
): ContourTexture {
  const nx = Math.max(1, Math.floor(field.nx || field.values?.[0]?.length || 0));
  const ny = Math.max(1, Math.floor(field.ny || field.values?.length || 0));
  const scale: ColorScale = getScale(opts.legendId) ?? getScale(String(field.var)) ?? getScale('temp')!;

  const grid = readFieldGrid(field.values, nx, ny);
  if (!fillMissingGrid(grid)) return blankTexture(mode);

  // ---- 1) 重采样到正方形浮点高度场（保持 bbox 长宽比，避免等值线被拉斜） ----
  const res = Math.max(64, Math.floor(opts.resolution ?? FIELD_GRID_RES));
  const size = textureSizeForBbox(field.bbox, res);
  const gw = size.width;
  const gh = size.height;
  const height4 = resampleBilinear(grid, gw, gh);

  // ---- 2) 等值线级别 ----
  const [lo, hi] = gridRange(height4);
  const baseInterval = contourIntervalFor(String(field.var));
  const { levels, interval } = buildContourLevels(lo, hi, baseInterval);
  /** 分层设色的色带色（levels.length+1 个） */
  const bandColors = bandColorTable(scale, levels, interval);

  // ---- 3) Marching Squares（纯色斑档不画线，也就不必提线） ----
  const perLevel: { level: number; segs: ContourSegment[] }[] =
    mode === 'fill'
      ? []
      : levels.map((level) => ({ level, segs: marchingSquares(height4, gw, gh, level) }));
  let segments = 0;
  for (const p of perLevel) segments += p.segs.length;

  // ---- 4) 出图尺寸（跟随 bbox 长宽比） ----
  const out = textureSizeForBbox(
    field.bbox,
    Math.max(512, Math.floor(Math.max(opts.width ?? 2048, opts.height ?? 0) || 2048)),
  );
  const W = opts.width ?? out.width;
  const H = opts.height ?? out.height;
  const k = W / 2048; // 线宽 / 字号缩放（贴图越小线越细）
  const sx = W / gw;
  const sy = H / gh;

  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('无法创建绘图上下文');

  // ---- 5) 填充（四档：离散色带 / 渐变淡 / 无 / 渐变实） ----
  let fillPixels = 0;
  if (mode === 'layered') {
    // 成品尺寸逐像素分类到「级别区间」，级内纯色、级间硬边界（不插值不羽化）
    fillPixels = drawLayeredFill(ctx, height4, gw, gh, W, H, bandColors, levels);
  } else if (mode === 'contour') {
    // 小图逐像素按色阶着色 → 平滑放大（连续渐变、alpha 0.15）
    fillPixels = drawGradientFill(ctx, height4, gw, gh, W, H, scale, CONTOUR_FILL_ALPHA);
  } else if (mode === 'fill') {
    // 连续渐变、alpha 0.6、无线
    fillPixels = drawGradientFill(ctx, height4, gw, gh, W, H, scale, FILL_MODE_ALPHA);
  }
  // mode === 'lines'：不画任何填充（fillPixels 保持 0），只画线 + 标注

  // ---- 6) 等值线（fill 档无线） ----
  ctx.save();
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  const labelStep = levels.length >= 12 ? 3 : 2;
  const labels: { x: number; y: number; text: string }[] = [];

  perLevel.forEach((p, li) => {
    ctx.beginPath();
    for (const s of p.segs) {
      ctx.moveTo(s[0] * sx, s[1] * sy);
      ctx.lineTo(s[2] * sx, s[3] * sy);
    }

    if (mode === 'lines') {
      // 纯线档没有填充层：「同层填充色压暗」无从谈起 → 用色阶在该级别的颜色本身，
      // 先描 1px 半透明白色衬底，再压彩色线，卫星影像 / 等高线底图上都站得住。
      const [r, g, b] = scaleColor(scale, p.level);
      const lw = Math.max(1, LINES_LINE_WIDTH * k);
      ctx.globalAlpha = 1;
      ctx.strokeStyle = LINES_HALO_INK;
      ctx.lineWidth = lw + LINES_HALO_EXTRA * Math.max(0.6, k);
      ctx.stroke();
      ctx.strokeStyle = `rgb(${r}, ${g}, ${b})`;
      ctx.lineWidth = lw;
      ctx.stroke();
    } else {
      // 分层设色：线色取「该级别之上的那一层色带」再压暗 35%；渐变模式取级别自身颜色
      const fillRgb: [number, number, number] =
        mode === 'layered'
          ? bandColors[Math.min(bandColors.length - 1, li + 1)]
          : scaleColor(scale, p.level);
      ctx.strokeStyle = darker(fillRgb, CONTOUR_LINE_DARKEN);
      ctx.globalAlpha = 0.92;
      ctx.lineWidth = Math.max(1, CONTOUR_LINE_WIDTH * k);
      ctx.stroke();
    }

    // 标注：每隔 labelStep 条线，挑离画面中心最近的线段中点
    if (li % labelStep !== 0) return;
    let best: ContourSegment | null = null;
    let bestD = Infinity;
    const cx = W / 2;
    const cy = H / 2;
    for (const s of p.segs) {
      const mx = ((s[0] + s[2]) / 2) * sx;
      const my = ((s[1] + s[3]) / 2) * sy;
      const len = Math.hypot((s[2] - s[0]) * sx, (s[3] - s[1]) * sy);
      // 注意：512 网格放大到 2048 后单条线段只有 ~4px，阈值不能按屏幕像素定
      if (len < 1.5) continue;
      const d = (mx - cx) ** 2 + (my - cy) ** 2;
      if (d < bestD) {
        bestD = d;
        best = s;
      }
    }
    if (!best) return;
    labels.push({
      x: ((best[0] + best[2]) / 2) * sx,
      y: ((best[1] + best[3]) / 2) * sy,
      text: `${formatLevel(p.level, interval)}${field.unit ? field.unit : scale.unit}`,
    });
  });
  ctx.restore();

  // ---- 7) 文字标注（水平、12px、半透明白底） ----
  if (labels.length) {
    const font = Math.max(10, Math.round(12 * k));
    ctx.save();
    ctx.font = `600 ${font}px -apple-system, "PingFang SC", "Helvetica Neue", sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    for (const l of labels) {
      const padX = Math.round(font * 0.28);
      const padY = Math.round(font * 0.2);
      const w = ctx.measureText(l.text).width;
      ctx.fillStyle = 'rgba(255, 255, 255, 0.78)';
      ctx.fillRect(
        l.x - w / 2 - padX,
        l.y - font / 2 - padY,
        w + padX * 2,
        font + padY * 2,
      );
      ctx.fillStyle = 'rgba(28, 36, 46, 0.92)';
      ctx.fillText(l.text, l.x, l.y);
    }
    ctx.restore();
  }

  // ---- 8) 风场箭头（叠在等值线之上） ----
  if (field.u && field.v) {
    drawArrowsForCanvas(ctx, field, nx, ny, W, H);
  }

  return {
    dataUrl: canvas.toDataURL('image/png'),
    levels,
    width: W,
    height: H,
    segments,
    points: segments * 2,
    interval,
    labelCount: labels.length,
    bands: mode === 'layered' ? bandColors.length : 0,
    fillPixels,
    pixels: W * H,
    mode,
  };
}

/** 连续渐变的填充：gw×gh 逐像素按色阶着色（平滑放大后即为渐变）。返回不透明像素数 */
function drawGradientFill(
  ctx: CanvasRenderingContext2D,
  height4: Float64Array,
  gw: number,
  gh: number,
  W: number,
  H: number,
  scale: ColorScale,
  alpha: number,
): number {
  const small = document.createElement('canvas');
  small.width = gw;
  small.height = gh;
  const sctx = small.getContext('2d');
  if (!sctx) throw new Error('无法创建绘图上下文');
  const fillImg = sctx.createImageData(gw, gh);
  let painted = 0;
  for (let i = 0; i < gw * gh; i++) {
    const v = height4[i];
    const o = i * 4;
    if (!Number.isFinite(v)) {
      fillImg.data[o + 3] = 0;
      continue;
    }
    const [r, g, b] = scaleColor(scale, v);
    fillImg.data[o] = r;
    fillImg.data[o + 1] = g;
    fillImg.data[o + 2] = b;
    fillImg.data[o + 3] = alpha;
    painted += 1;
  }
  sctx.putImageData(fillImg, 0, 0);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(small, 0, 0, gw, gh, 0, 0, W, H);
  return painted;
}

/** 级别数值格式：间隔 < 1 保留 1 位，否则整数 */
function formatLevel(v: number, interval: number): string {
  if (interval < 1) return String(Math.round(v * 100) / 100);
  return String(Math.round(v));
}

/**
 * 在任意尺寸画布上按网格坐标画风场箭头：每 3 格一支，深灰半透明 + 白晕。
 */
function drawArrowsForCanvas(
  ctx: CanvasRenderingContext2D,
  field: FieldData,
  nx: number,
  ny: number,
  W: number,
  H: number,
) {
  const cellW = W / nx;
  const cellH = H / ny;
  const cell = Math.min(cellW, cellH) * ARROW_EVERY;
  const maxLen = cell * 0.82;
  const minLen = maxLen * 0.32;

  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  for (const pass of [0, 1] as const) {
    ctx.strokeStyle = pass === 0 ? ARROW_HALO : ARROW_INK;
    ctx.lineWidth = pass === 0 ? Math.max(2, 3 * (W / 2048)) : Math.max(1, 1.5 * (W / 2048));

    for (let row = ARROW_EVERY >> 1; row < ny; row += ARROW_EVERY) {
      const uLine = field.u?.[row] ?? [];
      const vLine = field.v?.[row] ?? [];
      const valLine = field.values?.[row] ?? [];
      for (let col = ARROW_EVERY >> 1; col < nx; col += ARROW_EVERY) {
        const u = num(uLine[col]);
        const v = num(vLine[col]);
        if (u === null || v === null) continue;
        if (num(valLine[col]) === null) continue;

        const speed = Math.hypot(u, v);
        const t = Math.min(1, Math.sqrt(speed / ARROW_MAX_SPEED));
        const len = minLen + (maxLen - minLen) * t;
        const x = (col + 0.5) * cellW;
        const y = (ny - 1 - row + 0.5) * cellH;
        const ang = Math.atan2(u, v);

        ctx.save();
        ctx.translate(x, y);
        ctx.rotate(ang);
        const half = len / 2;
        const head = Math.max(2.5, len * 0.36);
        ctx.beginPath();
        ctx.moveTo(0, half);
        ctx.lineTo(0, -half);
        ctx.moveTo(0, -half);
        ctx.lineTo(-head * 0.52, -half + head);
        ctx.moveTo(0, -half);
        ctx.lineTo(head * 0.52, -half + head);
        ctx.stroke();
        ctx.restore();
      }
    }
  }
  ctx.restore();
}

/** 图例里的说明文字：模式名 · 间隔 X 单位（纯色斑档无等值线，只报模式） */
export function fieldRenderNote(
  field: Pick<FieldData, 'var' | 'unit'>,
  mode: FieldRenderMode = getFieldRenderMode(),
): string {
  const meta = fieldModeMeta(mode);
  if (!meta.lines) return `${meta.label}（无等值线）。`;
  const iv = contourIntervalFor(String(field.var));
  const unit = field.unit ?? '';
  return `${meta.label} · 间隔 ${iv}${unit}`;
}

/* ------------------------------------------------------------------ *
 * v1.5 图例：与地图色带一致的离散色块
 * ------------------------------------------------------------------ */

export interface LayeredLegendInfo {
  /** CSS 背景：硬边界色块（与地图上的色带一一对应） */
  gradient: string;
  /** 级别刻度（百分比定位） */
  ticks: Array<{ pct: number; label: string }>;
  interval: number;
  bands: number;
}

/**
 * 分层设色图例：按「固定域 + 等值间隔」切块，块内纯色、块间硬边界。
 * 级别与地图同源（都是 interval 的整数倍），所以图例色块和地图色带对得上。
 */
export function layeredLegend(
  scale: ColorScale,
  interval: number,
  opts: { tickEvery?: number; format?: (v: number) => string } = {},
): LayeredLegendInfo {
  const [a, b] = scale.domain;
  const span = b - a || 1;
  const { levels, interval: iv } = buildContourLevels(a, b, interval);
  const colors = bandColorTable(scale, levels, iv);
  const fmt = opts.format ?? ((v: number) => formatLevel(v, iv));

  // 色带边界：域下限 + 域内级别 + 域上限
  const edges = [a, ...levels.filter((v) => v > a && v < b), b];
  const parts: string[] = [];
  for (let i = 0; i < edges.length - 1; i++) {
    const p1 = ((edges[i] - a) / span) * 100;
    const p2 = ((edges[i + 1] - a) / span) * 100;
    const c = colors[Math.min(colors.length - 1, i)];
    parts.push(`rgb(${c[0]}, ${c[1]}, ${c[2]}) ${p1.toFixed(2)}% ${p2.toFixed(2)}%`);
  }

  const tickEvery = Math.max(1, Math.floor(opts.tickEvery ?? 3));
  const ticks: Array<{ pct: number; label: string }> = [];
  levels.forEach((v, i) => {
    if (v <= a || v >= b) return;
    if (i % tickEvery !== 0) return;
    ticks.push({ pct: ((v - a) / span) * 100, label: fmt(v) });
  });

  return {
    gradient: `linear-gradient(90deg, ${parts.join(', ')})`,
    ticks,
    interval: iv,
    bands: colors.length,
  };
}
