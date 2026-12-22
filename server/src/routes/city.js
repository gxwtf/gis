// 契约 v1.4 · I. 城市数据包
// GET /api/city/:code/layers  → 图层目录（统一信封，data 为数组）
// GET /api/city/:code/:layer  → 原始 GeoJSON（不使用信封）
//
// 所有 GeoJSON 在进程启动时一次性读入内存（几 MB），请求路径上不读盘、不序列化。
// 数据由 scripts/fetch-city-data.mjs 生成，落盘目录 src/data/city/<code>/。
import { Router } from 'express';
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.resolve(__dirname, '..', 'data', 'city');

const CACHE_CONTROL = 'public, max-age=86400';

// 图层定义：id 即 URL 路径段，file 为磁盘文件名（默认 <id>.geojson）
const LAYER_DEFS = {
  beijing: [
    {
      id: 'districts',
      name: '区县边界',
      group: 'admin',
      kind: 'geojson',
      note: '16 个市辖区，边界含 name/adcode/center',
      attribution: '阿里云 DataV.GeoAtlas（areas_v3）',
    },
    {
      id: 'districts-population',
      name: '常住人口（分级）',
      group: 'admin',
      kind: 'choropleth',
      note: '按区县着色，单位万人；每要素带 population/populationUnit/populationSource',
      attribution: '北京市统计局《北京区域统计年鉴》/ zh.wikipedia「北京市」',
      valueField: 'population',
      unit: '万人',
    },
    {
      id: 'subway-lines',
      name: '地铁线路',
      group: 'transit',
      kind: 'geojson',
      note: 'OSM 分段 way 原始几何，按 colour 着色；非拓扑归并线路',
      attribution: 'OpenStreetMap contributors / Overpass API',
    },
    {
      id: 'subway-stations',
      name: '地铁站',
      group: 'transit',
      kind: 'geojson',
      note: 'station=subway 的站点（点）',
      attribution: 'OpenStreetMap contributors / Overpass API',
    },
    {
      id: 'roads-major',
      name: '高速与快速路',
      group: 'transit',
      kind: 'geojson',
      note: '已裁剪：仅 motorway|trunk（环路+高速），线路抽稀',
      attribution: 'OpenStreetMap contributors / Overpass API',
    },
    {
      id: 'poi-hospitals',
      name: '医院',
      group: 'poi',
      kind: 'geojson',
      note: '已裁剪：单类上限 300 条（nwr，取中心点）',
      attribution: 'OpenStreetMap contributors / Overpass API',
    },
    {
      id: 'poi-universities',
      name: '高校',
      group: 'poi',
      kind: 'geojson',
      note: '已裁剪：单类上限 300 条（nwr，取中心点）',
      attribution: 'OpenStreetMap contributors / Overpass API',
    },
    {
      id: 'poi-attractions',
      name: '景点',
      group: 'poi',
      kind: 'geojson',
      note: '已裁剪：单类上限 300 条（nwr，取中心点）',
      attribution: 'OpenStreetMap contributors / Overpass API',
    },
  ],
};

const CITY_NAMES = {
  beijing: { name: '北京市', adcode: '110000' },
};

/** 启动时装载：city -> { catalog: [...], layers: Map(id -> { text, features, bytes }) } */
function loadAll() {
  const cities = new Map();
  let totalBytes = 0;
  for (const [code, defs] of Object.entries(LAYER_DEFS)) {
    const layers = new Map();
    const catalog = [];
    for (const def of defs) {
      const file = path.join(DATA_DIR, code, def.file || `${def.id}.geojson`);
      if (!existsSync(file)) continue;
      try {
        const text = readFileSync(file, 'utf8');
        const geo = JSON.parse(text);
        if (!geo || geo.type !== 'FeatureCollection' || !Array.isArray(geo.features) || geo.features.length === 0) {
          continue;
        }
        layers.set(def.id, { text, features: geo.features.length, bytes: Buffer.byteLength(text) });
        catalog.push({
          ...def,
          count: geo.features.length,
          bytes: Buffer.byteLength(text),
        });
        totalBytes += Buffer.byteLength(text);
      } catch {
        // 坏文件不进目录，避免把残缺数据发给前端
      }
    }
    if (layers.size > 0) cities.set(code, { catalog, layers });
  }
  return { cities, totalBytes };
}

const { cities, totalBytes } = loadAll();
process.stdout.write(`${JSON.stringify({
  level: 'info',
  ts: new Date().toISOString(),
  msg: 'city data loaded',
  cities: [...cities.keys()],
  layers: [...cities.values()].reduce((n, c) => n + c.layers.size, 0),
  bytes: totalBytes,
})}\n`);

export function listCities() {
  return [...cities.keys()];
}

const router = Router();

router.get('/:code/layers', (req, res) => {
  const entry = cities.get(req.params.code);
  if (!entry) {
    return res.fail(404, 'NOT_FOUND', `未支持的城市数据包: ${req.params.code}（当前支持: ${[...cities.keys()].join(', ') || '无'}）`);
  }
  res.setHeader('Cache-Control', 'public, max-age=3600');
  res.locals.cached = true;
  return res.ok(entry.catalog.map((l) => ({ ...l })), { cached: true });
});

router.get('/:code/:layer', (req, res) => {
  const { code, layer } = req.params;
  const entry = cities.get(code);
  if (!entry) {
    return res.fail(404, 'NOT_FOUND', `未支持的城市数据包: ${code}`);
  }
  const hit = entry.layers.get(layer);
  if (!hit) {
    return res.fail(404, 'NOT_FOUND', `城市 ${code} 下没有图层: ${layer}`);
  }
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', CACHE_CONTROL);
  res.setHeader('X-GIS-Features', String(hit.features));
  res.setHeader('X-GIS-Layer', layer);
  res.setHeader('X-GIS-City', code);
  res.setHeader('ETag', `"${code}-${layer}-${hit.bytes}"`);
  res.locals.cached = true;
  return res.status(200).send(hit.text);
});

export { LAYER_DEFS, CITY_NAMES, DATA_DIR };
export default router;
