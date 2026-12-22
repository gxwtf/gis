// 契约 v1.3 · H. GET /api/layers
// 图层目录。首次请求时并发 HEAD 探测每个 GIBS 模板（z=2 的 2/1/3），
// 不可用的图层直接不进目录（绝不把坏模板发给前端）。目录缓存 6 小时。
import { Router } from 'express';
import { withCache } from '../lib/cache.js';
import { headOk, fetchUpstream } from '../lib/http.js';
import { resolvePrecip } from './precip.js';
import { resolveSatellite } from './satellite.js';

const GIBS = 'https://gibs.earthdata.nasa.gov/wmts/epsg3857/best';
const MAX_LEVEL = 6;
const TTL_SECONDS = 6 * 60 * 60;
const PROBE_TIMEOUT_MS = 6000;

const template = (layer) => `${GIBS}/${layer}/default/default/GoogleMapsCompatible_Level6/{z}/{y}/{x}.png`;

// v1.5 清理：删掉 air-temp / air-temp-monthly / pressure / wind-speed（与实时场重复，
// 且后三条是气候态月均，极易被误读成实时）与 sea-temp（GHRSST 栅格，改由 field-sst 等值线替代）。
// 仅保留这两条 GIBS 栅格：一个量两个方向，实时场做不了。
const RASTER_NOTE = (maxLevel) => `（栅格，原生最高 z${maxLevel}，放大后为插值）`;

// 静态 GIBS 图层（时间段一律字面量 default；带日期会 404，已实测）
const STATIC_LAYERS = [
  {
    id: 'current-zonal',
    name: '洋流（东西向）',
    group: 'ocean',
    type: 'gibs',
    raster: true,
    template: template('OSCAR_Sea_Surface_Currents_Zonal'),
    maxLevel: MAX_LEVEL,
    opacity: 0.8,
    unit: 'm/s',
    attribution: 'NASA GIBS / OSCAR',
    note: `红=向东，蓝=向西（分量，非速率）${RASTER_NOTE(MAX_LEVEL)}`,
    legend: 'current',
  },
  {
    id: 'current-meridional',
    name: '洋流（南北向）',
    group: 'ocean',
    type: 'gibs',
    raster: true,
    template: template('OSCAR_Sea_Surface_Currents_Meridional'),
    maxLevel: MAX_LEVEL,
    opacity: 0.8,
    unit: 'm/s',
    attribution: 'NASA GIBS / OSCAR',
    note: `红=向北，蓝=向南（分量，非速率）${RASTER_NOTE(MAX_LEVEL)}`,
    legend: 'current',
  },
];

// 实时气象场图层（type=field）：不走瓦片，前端拿 bbox/step 去调 /api/field。
// 三个陆地 var 共用一份 bundle（20 分钟），sst 用独立海洋 bundle（30 分钟）。
const FIELD_BBOX = [73, 15, 136, 55];
const FIELD_STEP = 3;
// 海温只关心近海/西太，bbox 收到 105..130E / 0..42N，step=3 → 9×15=135 点
const SST_BBOX = [105, 0, 130, 42];
const SST_STEP = 3;
const FIELD_LAYERS = [
  {
    id: 'field-temp',
    name: '实时气温',
    group: 'weather',
    type: 'field',
    fieldVar: 'temp',
    bbox: [...FIELD_BBOX],
    step: FIELD_STEP,
    unit: '°C',
    attribution: 'Open-Meteo',
    note: '实时（模型插值），约 15 分钟更新',
    opacity: 0.75,
  },
  {
    id: 'field-pressure',
    name: '实时气压',
    group: 'weather',
    type: 'field',
    fieldVar: 'pressure',
    bbox: [...FIELD_BBOX],
    step: FIELD_STEP,
    unit: 'hPa',
    attribution: 'Open-Meteo',
    note: '实时（模型插值），海平面气压，约 15 分钟更新',
    opacity: 0.75,
  },
  {
    id: 'field-wind',
    name: '实时风场',
    group: 'weather',
    type: 'field',
    fieldVar: 'wind',
    bbox: [...FIELD_BBOX],
    step: FIELD_STEP,
    unit: 'm/s',
    attribution: 'Open-Meteo',
    note: '实时（模型插值），箭头指风向，约 15 分钟更新',
    opacity: 0.75,
  },
  {
    id: 'field-sst',
    name: '海表温度',
    group: 'ocean',
    type: 'field',
    fieldVar: 'sst',
    bbox: [...SST_BBOX],
    step: SST_STEP,
    unit: '°C',
    attribution: 'Open-Meteo Marine',
    note: '等值线化渲染（逐格取海温，前端按等温线连线）；来自 Marine 模型，陆地无数据，只覆盖海面',
    opacity: 0.7,
  },
];

// 固定探针：z=2 的 2/1/3 覆盖东亚，常年有数据
const probeUrl = (tpl) => tpl.replace('{z}', '2').replace('{y}', '1').replace('{x}', '3');

async function probeTemplate(tpl) {
  const url = probeUrl(tpl);
  if (await headOk(url, { timeout: PROBE_TIMEOUT_MS })) return true;
  // GIBS 偶发不支持 HEAD：Range GET 再确认一次，避免误判
  try {
    const res = await fetchUpstream(url, { timeout: PROBE_TIMEOUT_MS, headers: { Range: 'bytes=0-0' } });
    return res.ok || res.status === 206;
  } catch {
    return false;
  }
}

// 探测失败重试一次：GIBS 偶发单次 HEAD 超时，若因此把整层从目录里摘掉，
// 前端会「莫名少一个图层」（目录还缓存 6 小时）。一次重试成本极低。
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

async function probeLayer(layer) {
  let ok = await probeTemplate(layer.template).catch(() => false);
  if (!ok) {
    await sleep(400);
    ok = await probeTemplate(layer.template).catch(() => false);
  }
  return ok ? layer : null;
}

/** 组装目录：静态 GIBS 按探测结果过滤；precip / satellite 复用各自解析器 */
export async function buildCatalog({ probe = probeLayer, precipResolver = resolvePrecip, satelliteResolver = resolveSatellite } = {}) {
  const staticP = Promise.all(STATIC_LAYERS.map((layer) => probe(layer).catch(() => null)));
  const precipP = Promise.resolve()
    .then(() => precipResolver())
    .then((pr) => (pr && pr.template ? {
      id: 'precip',
      name: '降水强度（IMERG）',
      group: 'weather',
      type: 'gibs',
      raster: true,
      template: pr.template,
      maxLevel: pr.maxLevel || MAX_LEVEL,
      opacity: 0.8,
      unit: 'mm/h',
      attribution: pr.attribution || 'NASA GIBS / GPM IMERG',
      note: `${pr.note || '全球降水强度（约 3 小时延迟）'}${RASTER_NOTE(pr.maxLevel || MAX_LEVEL)}`,
      legend: 'precipitation',
    } : null))
    .catch(() => null);
  const satelliteP = Promise.resolve()
    .then(() => satelliteResolver())
    .then((sat) => (sat && sat.template ? {
      id: 'satellite',
      name: '卫星云图（真彩色）',
      group: 'weather',
      type: 'gibs',
      raster: true,
      template: sat.template,
      maxLevel: sat.maxLevel || 9,
      opacity: 1,
      unit: null,
      attribution: sat.attribution || 'NASA GIBS / VIIRS',
      note: `真彩色云图，日期 ${sat.date || '未知'}（近实时）${RASTER_NOTE(sat.maxLevel || 9)}`,
      legend: null,
    } : null))
    .catch(() => null);

  const [staticOk, precip, satellite] = await Promise.all([staticP, precipP, satelliteP]);
  const ok = staticOk.filter(Boolean);
  // 排序：实时气象场 → 气象栅格 → 海洋（海温场在前，其后洋流栅格）
  const out = [
    ...FIELD_LAYERS.filter((l) => l.group === 'weather').map((l) => ({ ...l, bbox: [...l.bbox] })),
    ...ok.filter((l) => l.group === 'weather'),
  ];
  if (precip) out.push(precip);
  if (satellite) out.push(satellite);
  out.push(...FIELD_LAYERS.filter((l) => l.group !== 'weather').map((l) => ({ ...l, bbox: [...l.bbox] })));
  out.push(...ok.filter((l) => l.group === 'ocean'));
  return out;
}

let inflight = null;
// 并发请求共用同一次探测，避免启动瞬间连打 7×N 个 HEAD
function loadCatalog() {
  if (!inflight) {
    inflight = buildCatalog().finally(() => { inflight = null; });
  }
  return inflight;
}

const router = Router();

router.get('/', async (req, res, next) => {
  try {
    const { data, cached, stale } = await withCache('layers:catalog', TTL_SECONDS, loadCatalog);
    res.setHeader('Cache-Control', 'public, max-age=3600');
    return res.ok(data, { cached, stale });
  } catch (err) {
    return next(err);
  }
});

export { STATIC_LAYERS as LAYER_CATALOG, FIELD_LAYERS, GIBS, template as layerTemplate };
export default router;
