import { Router } from 'express';
import { withCache } from '../lib/cache.js';
import { headOk, fetchUpstream } from '../lib/http.js';

const MAX_LEVEL = 9;
const TTL_SECONDS = 6 * 60 * 60;
const MAX_BACKFILL_DAYS = 4;

// 契约指定 VIIRS_SNPP；实测 GIBS 上该图层近期全 404（数据源停更），
// 因此按顺序回退到同系列 NOAA20 / NOAA21，template 始终指向真正可用的图层。
const LAYERS = [
  'VIIRS_SNPP_CorrectedReflectance_TrueColor',
  'VIIRS_NOAA20_CorrectedReflectance_TrueColor',
  'VIIRS_NOAA21_CorrectedReflectance_TrueColor',
];

function template(layer, date) {
  return `https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/${layer}/default/${date}/GoogleMapsCompatible_Level${MAX_LEVEL}/{z}/{y}/{x}.jpg`;
}

function ymd(date) {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, '0');
  const d = String(date.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

// 用 z=2 覆盖东亚的固定瓦片做探测（2/1/3 ≈ 中国及周边，常年有云图数据）
function probeUrl(layer, dateStr) {
  return template(layer, dateStr).replace('{z}', '2').replace('{y}', '1').replace('{x}', '3');
}

async function probe(layer, dateStr) {
  const url = probeUrl(layer, dateStr);
  if (await headOk(url, { timeout: 5000 })) return true;
  // 少数情况服务器不支持 HEAD：用 Range GET 再确认一次，避免误判
  try {
    const res = await fetchUpstream(url, { timeout: 5000, headers: { Range: 'bytes=0-0' } });
    return res.ok || res.status === 206;
  } catch {
    return false;
  }
}

async function resolveLatest() {
  const now = new Date();
  for (let back = 0; back <= MAX_BACKFILL_DAYS; back += 1) {
    const dateStr = ymd(new Date(now.getTime() - back * 24 * 60 * 60 * 1000));
    // 同一天并行探测所有候选图层，取第一个可用的
    const results = await Promise.all(LAYERS.map((layer) => probe(layer, dateStr).catch(() => false)));
    const idx = results.indexOf(true);
    if (idx >= 0) {
      return {
        date: dateStr,
        template: template(LAYERS[idx], dateStr),
        maxLevel: MAX_LEVEL,
        attribution: 'NASA GIBS / VIIRS',
      };
    }
  }
  // 全部探测失败：退回前一天 + 契约指定的 SNPP 模板（形状仍然合法）
  const fallback = ymd(new Date(now.getTime() - 24 * 60 * 60 * 1000));
  return {
    date: fallback,
    template: template(LAYERS[0], fallback),
    maxLevel: MAX_LEVEL,
    attribution: 'NASA GIBS / VIIRS',
  };
}

const router = Router();

router.get('/', async (req, res, next) => {
  try {
    const { data, cached, stale } = await withCache('satellite', TTL_SECONDS, resolveLatest);
    return res.ok(data, { cached, stale });
  } catch (err) {
    return next(err);
  }
});

// 供 /api/layers 复用（不改动返回值形状）
export { resolveLatest as resolveSatellite };
export default router;
