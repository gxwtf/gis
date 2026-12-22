/**
 * 等值线渲染单测（Node，无 canvas 依赖：用桩替代 document.createElement('canvas')）。
 *
 *   cd web && node scripts/test-contour.mjs
 *
 * 做三件事：
 *  1. 用 22×14 的假数据（含 null 缺测）跑四档渲染（layered/contour/lines/fill），
 *     断言级别数、线段数、颜色数、不透明像素占比等差异；
 *  2. 抓真实 /api/field 的 temp / pressure / wind，四档各跑一遍并打印统计；
 *  3. 任一断言失败 → 退出码 1。
 */
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';

const here = path.dirname(fileURLToPath(import.meta.url));

/* ---------------- canvas 桩 ---------------- */

class FakeImageData {
  constructor(w, h) {
    this.width = w;
    this.height = h;
    this.data = new Uint8ClampedArray(w * h * 4);
  }
}

class FakeCtx {
  constructor(canvas) {
    this.canvas = canvas;
    this.ops = 0;
    this.textCalls = [];
    this.strokes = 0;
    this.lineWidth = 1;
    this.strokeStyle = '#000';
    this.fillStyle = '#000';
    this.font = '12px sans-serif';
    this.globalAlpha = 1;
    this.lineJoin = 'miter';
    this.lineCap = 'butt';
    this.imageSmoothingEnabled = true;
    this.imageSmoothingQuality = 'low';
    this.textAlign = 'start';
    this.textBaseline = 'alphabetic';
  }
  createImageData(w, h) {
    return new FakeImageData(w, h);
  }
  putImageData(img) {
    this.ops += 1;
    (globalThis.__imageDatas ??= []).push(img);
    // 记录像素里是否有非零 alpha，确保确实画了东西
    let painted = 0;
    for (let i = 3; i < img.data.length; i += 4) if (img.data[i] > 0) painted += 1;
    this.paintedPixels = painted;
  }
  drawImage() {
    this.ops += 1;
  }
  save() {}
  restore() {}
  beginPath() {
    this._pts = 0;
  }
  moveTo() {
    this._pts = (this._pts ?? 0) + 1;
  }
  lineTo() {
    this._pts = (this._pts ?? 0) + 1;
  }
  stroke() {
    this.strokes += 1;
    this.ops += 1;
  }
  fillRect() {
    this.ops += 1;
  }
  fillText(t) {
    this.textCalls.push(t);
    this.ops += 1;
  }
  measureText(t) {
    return { width: String(t).length * 7 };
  }
  translate() {}
  rotate() {}
  clip() {}
  rect() {}
  closePath() {}
  setLineDash() {}
}

class FakeCanvas {
  constructor() {
    this.width = 1;
    this.height = 1;
    this._ctx = null;
  }
  getContext() {
    if (!this._ctx) {
      this._ctx = new FakeCtx(this);
      (globalThis.__fakeCtxs ??= []).push(this._ctx);
    }
    return this._ctx;
  }
  toDataURL() {
    return `data:image/png;base64,STUB_${this.width}x${this.height}`;
  }
}

globalThis.document = {
  createElement(tag) {
    if (tag !== 'canvas') throw new Error(`unexpected element: ${tag}`);
    return new FakeCanvas();
  },
};

/* ---------------- 载入 TS 源 ---------------- */

// 用仓库自带的 typescript 把 TS 源转成 ESM（不引入额外依赖）：只去掉类型 + 给相对导入补 .js
const tsMod = await import('typescript');
const ts = tsMod.default ?? tsMod;
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gx-contour-'));
const libDir = path.join(here, '../src/lib');

function transpile(name) {
  const src = fs.readFileSync(path.join(libDir, `${name}.ts`), 'utf8');
  let js = ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2020 },
    fileName: `${name}.ts`,
  }).outputText;
  js = js.replace(/from '\.\/([A-Za-z0-9_-]+)'/g, "from './$1.js'");
  fs.writeFileSync(path.join(tmpDir, `${name}.js`), js);
  return pathToFileURL(path.join(tmpDir, `${name}.js`)).href;
}

for (const f of ['types', 'scales', 'contour-helpers']) transpile(f);
const fieldMod = await import(transpile('field'));
const helperMod = await import(pathToFileURL(path.join(tmpDir, 'contour-helpers.js')).href);

const { renderContourTexture, contourIntervalFor } = fieldMod;
const { readFieldGrid, fillMissingGrid, resampleBilinear, gridRange } = helperMod;

let failures = 0;
function check(name, cond, extra = '') {
  if (cond) {
    console.log(`  ✓ ${name}${extra ? ` — ${extra}` : ''}`);
  } else {
    failures += 1;
    console.log(`  ✗ ${name}${extra ? ` — ${extra}` : ''}`);
  }
}

function makeFake(nx = 22, ny = 14) {
  const values = [];
  for (let r = 0; r < ny; r++) {
    const line = [];
    for (let c = 0; c < nx; c++) {
      const lat = 15 + (40 * r) / (ny - 1);
      const lon = 73 + (63 * c) / (nx - 1);
      let v = 28 - (lat - 15) * 0.9 + Math.sin(lon / 9) * 6 + Math.cos(r / 2) * 1.5;
      if ((r === 2 && c === 3) || (r === 5 && c === 10) || (r === 9 && c === 15)) v = null;
      line.push(v);
    }
    values.push(line);
  }
  return {
    var: 'temp',
    unit: '°C',
    label: '2 米气温',
    bbox: [73, 15, 136, 55],
    step: 4,
    nx,
    ny,
    time: '2026-11-12T13:30',
    source: 'synthetic',
    values,
    min: 2,
    max: 36,
    note: 'synthetic 22x14',
  };
}

/** 数一张 ImageData 里「不透明像素」的 RGB 颜色种数（1<<24 位图，省内存） */
function countColors(img) {
  const seen = new Uint8Array(1 << 24);
  let n = 0;
  const d = img.data;
  for (let i = 0; i < d.length; i += 4) {
    if (d[i + 3] === 0) continue;
    const key = (d[i] << 16) | (d[i + 1] << 8) | d[i + 2];
    if (seen[key]) continue;
    seen[key] = 1;
    n += 1;
  }
  return n;
}

/** 取最近一次 putImageData 的像素（= 填充层，箭头是 stroke 不改像素） */
function lastFill() {
  const list = globalThis.__imageDatas ?? [];
  return list[list.length - 1];
}

console.log('[1] 假数据 22×14（含 null）');
const fake = makeFake();
const t0 = Date.now();
const res = renderContourTexture(fake, { legendId: 'temp' });
const ms = Date.now() - t0;
check('级别数在 3~24', res.levels.length >= 3 && res.levels.length <= 24, `${res.levels.length} 级`);
check('线段端点数 > 200', res.points > 200, `${res.segments} 段 / ${res.points} 点`);
check('贴图尺寸合理', res.width >= 256 && res.height >= 256, `${res.width}×${res.height}`);
const ctxs = globalThis.__fakeCtxs ?? [];
const labels = ctxs.flatMap((c) => c.textCalls ?? []);
console.log(`    [debug] labelCount=${res.labelCount} ctxs=${ctxs.length} ops=${ctxs.map((c) => c.ops).join(',')}`);
check('有文字标注（含单位）', labels.length > 0, `${labels.length} 个：${labels.slice(0, 4).join(' / ')}`);
check('渲染耗时 < 3s', ms < 3000, `${ms}ms`);

// null 补齐后无 NaN
const g = readFieldGrid(fake.values, fake.nx, fake.ny);
const okFill = fillMissingGrid(g);
const hf = resampleBilinear(g, 512, 512);
let nan = 0;
for (let i = 0; i < hf.length; i++) if (!Number.isFinite(hf[i])) nan += 1;
check('fillMissingGrid 成功', okFill);
check('插值后无 NaN', nan === 0, `${nan} 个 NaN / ${hf.length}`);
const [gmin, gmax] = gridRange(hf);
check('插值后数值范围合理', Number.isFinite(gmin) && Number.isFinite(gmax) && gmax > gmin, `${gmin.toFixed(1)}..${gmax.toFixed(1)}`);

// 纯缺测 → 空贴图
const empty = renderContourTexture(
  { ...fake, values: fake.values.map((l) => l.map(() => null)) },
  { legendId: 'temp' },
);
check('整块无数据返回空贴图', empty.empty === true && empty.levels.length === 0);

/* ---------------- 四档产物差异 ---------------- */
console.log('[1b] 四档产物差异（layered / contour / lines / fill）');
const { renderLayeredTexture, renderLinesTexture, renderFillTexture, FIELD_MODES } = fieldMod;

/** 跑一档：返回产物 + 该次渲染的填充像素统计 */
function renderMode(mode) {
  globalThis.__imageDatas = [];
  globalThis.__fakeCtxs = [];
  const out =
    mode === 'layered'
      ? renderLayeredTexture(fake, { legendId: 'temp' })
      : mode === 'contour'
        ? renderContourTexture(fake, { legendId: 'temp' })
        : mode === 'lines'
          ? renderLinesTexture(fake, { legendId: 'temp' })
          : renderFillTexture(fake, { legendId: 'temp' });
  const imgs = globalThis.__imageDatas ?? [];
  // 不透明像素数：把本次渲染写出的所有 ImageData 里 alpha>0 的像素加起来
  let opaque = 0;
  for (const img of imgs) {
    for (let k = 3; k < img.data.length; k += 4) if (img.data[k] > 0) opaque += 1;
  }
  const total = out.width * out.height;
  const colors = imgs.length ? countColors(imgs[imgs.length - 1]) : 0;
  const top = imgs.length ? imgs[imgs.length - 1] : null;
  const ctxs = globalThis.__fakeCtxs ?? [];
  // 主画布 = 和贴图同尺寸的那个（contour/fill 会多一个 gw×gh 的小填充画布）
  const mainCtx =
    [...ctxs].reverse().find((c) => c.canvas.width === out.width && c.canvas.height === out.height) ?? null;
  const strokes = mainCtx ? mainCtx.strokes : 0;
  return { mode, out, imgs, opaque, total, ratio: opaque / total, colors, top, strokes };
}

const results = {};
for (const meta of FIELD_MODES) results[meta.id] = renderMode(meta.id);

for (const meta of FIELD_MODES) {
  const r = results[meta.id];
  console.log(
    `    ${meta.id.padEnd(8)} ${meta.short.padEnd(3)} 尺寸 ${r.out.width}×${r.out.height} / ` +
      `级别 ${r.out.levels.length} / 色带 ${r.out.bands} / 颜色 ${r.colors} 种 / ` +
      `线段 ${r.out.segments} / 描边 ${r.strokes} / 标注 ${r.out.labelCount} / ` +
      `不透明像素 ${r.opaque}/${r.total}（${(r.ratio * 100).toFixed(2)}%）`,
  );
}

const layered = results.layered;
const contour = results.contour;
const lines = results.lines;
const fill = results.fill;

check('layered 色带数 = 级别数 + 1', layered.out.bands === layered.out.levels.length + 1, `${layered.out.bands} 带`);
check(
  'layered 颜色数 = 级别数 + 1（离散色带）',
  layered.colors === layered.out.levels.length + 1,
  `${layered.colors} 种 vs ${layered.out.levels.length + 1}`,
);
check('layered 填充是全尺寸位图（无平滑放大）', layered.top.width === layered.out.width, `${layered.top.width}×${layered.top.height}`);
check('layered 色带 alpha≈0.42', Math.abs(layered.top.data[3] / 255 - 0.42) < 0.01, `${(layered.top.data[3] / 255).toFixed(2)}`);

check('contour 颜色数 > 100（连续渐变）', contour.colors > 100, `${contour.colors} 种`);
check('contour 填充是低分辨率位图（放大后渐变）', contour.top.width < 1024, `${contour.top.width}×${contour.top.height}`);
check('contour 渐变 alpha≈0.15', Math.abs(contour.top.data[3] / 255 - 0.15) < 0.01, `${(contour.top.data[3] / 255).toFixed(3)}`);

check(
  'lines 不透明像素 < 总量的 5%（无填充）',
  lines.ratio < 0.05,
  `${lines.opaque}/${lines.total} = ${(lines.ratio * 100).toFixed(2)}%`,
);
check('lines 完全不写填充位图（fillPixels = 0）', lines.out.fillPixels === 0, String(lines.out.fillPixels));
check('lines 仍有等值线', lines.out.segments === layered.out.segments && lines.out.segments > 0, `${lines.out.segments} 段`);
check('lines 仍有数值标注', lines.out.labelCount > 0, `${lines.out.labelCount} 个`);
check(
  'lines 是两遍描边（白衬底 + 彩色线）',
  lines.strokes >= layered.strokes * 2 - layered.out.levels.length,
  `lines ${lines.strokes} vs layered ${layered.strokes} 遍`,
);

check('fill 线段数为 0（不画等值线）', fill.out.segments === 0, String(fill.out.segments));
check('fill 没有标注', fill.out.labelCount === 0, String(fill.out.labelCount));
check('fill 渐变 alpha≈0.6', Math.abs(fill.top.data[3] / 255 - 0.6) < 0.01, `${(fill.top.data[3] / 255).toFixed(2)}`);
check('fill 颜色数 > 100（连续渐变）', fill.colors > 100, `${fill.colors} 种`);
check('三档带线模式线段数一致', layered.out.segments === contour.out.segments && contour.out.segments === lines.out.segments, `${layered.out.segments}/${contour.out.segments}/${lines.out.segments}`);

// 运行时模式状态机（无 window 时也不能抛错）
console.log('[1c] 运行时模式状态');
const modeMod = fieldMod;
check('默认模式 = layered', modeMod.getFieldRenderMode() === 'layered', modeMod.getFieldRenderMode());
check('≥2 层自动 → lines', modeMod.autoFieldMode(2) === 'lines' && modeMod.autoFieldMode(1) === 'layered');
modeMod.setFieldRenderMode('fill');
check('手动改档后 pin 住', modeMod.isFieldModePinned() === true && modeMod.getFieldRenderMode() === 'fill');
check('pin 后不再自动降级', modeMod.syncAutoFieldMode(3) === 'fill', modeMod.getFieldRenderMode());
modeMod.setFieldModePinned(false, 3);
check('解除 pin 后按图层数重算', modeMod.getFieldRenderMode() === 'lines', modeMod.getFieldRenderMode());
modeMod.setFieldModePinned(false, 1);
check('降回 1 层 → layered', modeMod.getFieldRenderMode() === 'layered', modeMod.getFieldRenderMode());

/* ---------------- 真实数据 ---------------- */
const API = process.env.FIELD_API || 'https://gis.gxwtf.cn/api/field';
console.log(`[2] 真实数据 ${API}`);
for (const v of ['temp', 'pressure', 'wind']) {
  const r = await fetch(`${API}?var=${v}`, { headers: { 'user-agent': 'gx-gis-contour-test' } });
  const env = await r.json();
  const data = env?.data;
  check(`${v} 接口返回 ok`, !!data, `${r.status}`);
  if (!data) continue;

  console.log(`    ${v}: 原始网格 ${data.nx}×${data.ny}  min=${data.min} max=${data.max}${data.unit}`);
  let base = null;
  for (const mode of ['layered', 'contour', 'lines', 'fill']) {
    const t = Date.now();
    globalThis.__imageDatas = [];
    const out =
      mode === 'layered'
        ? renderLayeredTexture(data, { legendId: v })
        : mode === 'contour'
          ? renderContourTexture(data, { legendId: v })
          : mode === 'lines'
            ? renderLinesTexture(data, { legendId: v })
            : renderFillTexture(data, { legendId: v });
    const imgs = globalThis.__imageDatas ?? [];
    let opaque = 0;
    for (const img of imgs) for (let k = 3; k < img.data.length; k += 4) if (img.data[k] > 0) opaque += 1;
    const total = out.width * out.height;
    const colors = imgs.length ? countColors(imgs[imgs.length - 1]) : 0;
    console.log(
      `      ${mode.padEnd(8)} ${out.width}×${out.height} / 级别 ${String(out.levels.length).padStart(2)}` +
        `（间隔 ${out.interval}${data.unit}） / 颜色 ${String(colors).padStart(5)} 种 / ` +
        `线段 ${String(out.segments).padStart(5)} / 标注 ${String(out.labelCount).padStart(2)} / ` +
        `不透明 ${(opaque / total * 100).toFixed(2)}% / ${Date.now() - t}ms`,
    );
    if (mode === 'layered') base = out;
    check(`${v}/${mode} 级别 3~24`, out.levels.length >= 3 && out.levels.length <= 24, String(out.levels.length));
    if (mode === 'fill') {
      check(`${v}/fill 线段 = 0`, out.segments === 0, String(out.segments));
    } else {
      check(`${v}/${mode} 线段 > 0`, out.segments > 0, String(out.segments));
    }
    if (mode === 'lines') check(`${v}/lines 无填充`, out.fillPixels === 0, String(out.fillPixels));
    if (mode === 'layered') check(`${v}/layered 色带数 = 级别数+1`, out.bands === out.levels.length + 1, String(out.bands));
  }
  check(`${v} 级别 3~24`, !!base && base.levels.length >= 3 && base.levels.length <= 24, String(base?.levels.length));
}

if (failures) {
  console.log(`\nFAILED: ${failures} 项断言未通过`);
  process.exit(1);
}
console.log('\nALL PASS');
