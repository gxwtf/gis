#!/usr/bin/env node
/**
 * 城市数据包管线（v1.4.0）
 * 用法：node scripts/fetch-city-data.mjs [--city beijing] [--only districts,subway-stations]
 *
 * 产出：src/data/city/<code>/<layer>.geojson
 * 设计原则：
 *  - 幂等：每个图层独立抓取、独立落盘，可反复重跑；失败不覆盖旧文件。
 *  - 可核实：人口只解析公开页面，解析不到就 population=null / populationSource="待补"。
 *  - 有红线：单文件 > 8MB 自动降级（道路只留 motorway、POI 各限 300、线条抽稀）。
 *  - 每步打印体量与耗时。
 */
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const DATA_ROOT = path.join(ROOT, 'src', 'data', 'city');

const UA = 'gx-gis/1.0 (+https://gis.gxwtf.cn)';
const OVERPASS = 'https://overpass-api.de/api/interpreter';
const DATAV = 'https://geo.datav.aliyun.com/areas_v3/bound/110000_full.json';
const MAX_LAYER_BYTES = 8 * 1024 * 1024;
const RETRIES = 3;

const CITIES = {
  beijing: {
    code: 'beijing',
    name: '北京市',
    adcode: '110000',
    districtBoundary: DATAV,
    areaQuery: 'area["name"="北京市"]["admin_level"="4"]->.a;',
    populationPage: '北京市', // zh.wikipedia 条目，含「北京市各区人口数据」表
    populationTitle: '北京区域统计年鉴（北京市统计局）',
  },
};

const t0 = Date.now();
const log = (msg) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${msg}`);
const round6 = (n) => (typeof n === 'number' && Number.isFinite(n) ? Math.round(n * 1e6) / 1e6 : null);
const fmtKB = (bytes) => `${(bytes / 1024).toFixed(0)}KB`;

async function curlFetch(url, body, timeout) {
  const { execFile } = await import('node:child_process');
  const args = ['-s', '-m', String(Math.round(timeout / 1000)), '-A', UA, '-H', 'Accept: application/json', url];
  if (body) args.unshift('-X', 'POST', '--data', body);
  return new Promise((resolve, reject) => {
    execFile('curl', args, { maxBuffer: 128 * 1024 * 1024 }, (err, stdout) => {
      if (err) return reject(err);
      if (!stdout || stdout.length < 20) return reject(new Error('curl 空响应'));
      resolve(stdout);
    });
  });
}

async function fetchText(url, { method = 'GET', body, timeout = 180000, label = url, accept = 'application/json' } = {}) {
  let lastErr;
  for (let attempt = 1; attempt <= RETRIES; attempt += 1) {
    const started = Date.now();
    try {
      const res = await fetch(url, {
        method,
        body,
        signal: AbortSignal.timeout(timeout),
        headers: { 'User-Agent': UA, Accept: accept, ...(body ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}) },
      });
      const text = await res.text();
      if (!res.ok) throw new Error(`HTTP ${res.status} ${text.slice(0, 120).replace(/\s+/g, ' ')}`);
      log(`${label} 第 ${attempt} 次成功 ${fmtKB(Buffer.byteLength(text))} / ${Date.now() - started}ms`);
      return text;
    } catch (err) {
      lastErr = err;
      log(`${label} 第 ${attempt} 次失败：${err.message}`);
      // 兜底：部分环境 node fetch 走不通（DNS/代理差异），用 curl 再试一次
      try {
        const fallback = await curlFetch(url, body, timeout);
        if (fallback) {
          log(`${label} 第 ${attempt} 次由 curl 兜底成功 ${fmtKB(Buffer.byteLength(fallback))}`);
          return fallback;
        }
      } catch (e2) {
        log(`${label} curl 兜底失败：${e2.message}`);
      }
      if (attempt < RETRIES) await new Promise((r) => setTimeout(r, attempt * 15000)); // 15s / 30s 退避
    }
  }
  throw new Error(`${label} 重试 ${RETRIES} 次仍失败：${lastErr?.message}`);
}

// 原始响应缓存（可复用，便于断点续跑 / 离线重放）：--raw=<dir> 或 RAW_DIR 环境变量
const RAW_DIR = (process.env.RAW_DIR || (process.argv.find((a) => a.startsWith('--raw=')) || '').split('=')[1] || '').trim();

async function overpass(query, label, cacheKey) {
  if (RAW_DIR && cacheKey) {
    const cached = path.join(RAW_DIR, `${cacheKey}.json`);
    try {
      const raw = await readFile(cached, 'utf8');
      if (raw.length > 100) {
        log(`${label} 复用原始缓存 ${cached} ${fmtKB(Buffer.byteLength(raw))}`);
        const j = JSON.parse(raw);
        if (Array.isArray(j.elements)) return j.elements;
      }
    } catch { /* 无缓存则回源 */ }
  }
  const text = await fetchText(OVERPASS, {
    method: 'POST',
    body: `data=${encodeURIComponent(query)}`,
    label,
  });
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`${label} 返回非 JSON`);
  }
  if (!Array.isArray(json.elements)) throw new Error(`${label} 缺少 elements`);
  return json.elements;
}

/** 抽稀：保留首末点 + 距离上一点大于 eps 的点（度）。轻量径向距离，够用且快。 */
function simplify(coords, eps) {
  if (coords.length <= 2) return coords;
  const out = [coords[0]];
  let [px, py] = coords[0];
  for (let i = 1; i < coords.length - 1; i += 1) {
    const [x, y] = coords[i];
    if (Math.abs(x - px) + Math.abs(y - py) >= eps) {
      out.push(coords[i]);
      px = x; py = y;
    }
  }
  out.push(coords[coords.length - 1]);
  return out;
}

function geomBBox(geometry) {
  let minX = Infinity; let minY = Infinity; let maxX = -Infinity; let maxY = -Infinity;
  const walk = (coords) => {
    if (typeof coords[0] === 'number') {
      const [x, y] = coords;
      if (x < minX) minX = x; if (x > maxX) maxX = x;
      if (y < minY) minY = y; if (y > maxY) maxY = y;
      return;
    }
    for (const c of coords) walk(c);
  };
  if (geometry) walk(geometry.coordinates);
  return Number.isFinite(minX) ? [round6(minX), round6(minY), round6(maxX), round6(maxY)] : null;
}

function makeFC(features, extra = {}) {
  return { type: 'FeatureCollection', ...extra, features };
}

async function writeLayer(city, layer, fc, note) {
  const dir = path.join(DATA_ROOT, city.code);
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, `${layer}.geojson`);
  const text = JSON.stringify(fc);
  const bytes = Buffer.byteLength(text);
  await writeFile(file, text);
  log(`✅ ${city.code}/${layer}.geojson ${fc.features.length} features ${fmtKB(bytes)}${note ? `（${note}）` : ''}`);
  return { layer, features: fc.features.length, bytes, note };
}

// ---------------------------------------------------------------- 区县边界
async function buildDistricts(city) {
  const text = await fetchText(city.districtBoundary, { label: '区县边界 datav' });
  const geo = JSON.parse(text);
  const features = (geo.features || []).map((f) => {
    const p = f.properties || {};
    const geometry = {
      type: f.geometry.type,
      coordinates: (function round(c) {
        return typeof c[0] === 'number' ? [round6(c[0]), round6(c[1])] : c.map(round);
      })(f.geometry.coordinates),
    };
    return {
      type: 'Feature',
      properties: {
        name: p.name || null,
        adcode: String(p.adcode || ''),
        center: Array.isArray(p.center) ? p.center.map(round6) : null,
        centroid: Array.isArray(p.centroid) ? p.centroid.map(round6) : null,
        level: p.level || 'district',
        bbox: geomBBox(geometry),
      },
      geometry,
    };
  });
  return makeFC(features, { city: city.code, layer: 'districts', source: 'aliyun-datav areas_v3' });
}

// ---------------------------------------------------------------- 人口（可核实来源）
/** 解析 zh.wikipedia 的 wikitext 中的「北京市各区人口数据」表。解析不到就返回空表。 */
export function parsePopulationTable(wikitext) {
  const out = new Map();
  if (!wikitext) return out;
  const blocks = wikitext.split(/\{\|/);
  const block = blocks.find((b) => b.includes('各区人口数据'));
  if (!block) return out;
  const yearMatch = block.match(/(\d{4})\s*年/);
  const year = yearMatch ? Number(yearMatch[1]) : null;
  const lines = block.split('\n');
  let pendingName = null;
  for (const raw of lines) {
    const line = raw.trim();
    if (line.startsWith('!')) {
      const nameMatch = line.replace(/^!+/, '').trim().match(/^([\u4e00-\u9fa5]{2,4}区)$/);
      pendingName = nameMatch ? nameMatch[1] : null;
      continue;
    }
    if (line === '|-' || line.startsWith('|+') || line.startsWith('|}')) { continue; }
    if (pendingName && line.startsWith('|')) {
      const cells = line.replace(/^\|/, '').split('||').map((s) => s.replace(/align="right"|style="[^"]*"/g, '').trim());
      const first = (cells[0] || '').replace(/^\|/, '').trim();
      const numMatch = first.match(/-?\d[\d,]*\.?\d*/);
      const pop = numMatch ? Number(numMatch[0].replace(/,/g, '')) : NaN;
      if (Number.isFinite(pop) && pop > 0) out.set(pendingName, pop);
      pendingName = null;
    }
  }
  return new Map([...out].map(([k, v]) => [k, { population: v, year }]));
}

async function buildPopulation(city, districtsFC) {
  const url = `https://zh.wikipedia.org/w/api.php?action=parse&page=${encodeURIComponent(city.populationPage)}&prop=wikitext&format=json&formatversion=2`;
  let table = new Map();
  let source = '待补';
  try {
    let text = null;
    if (RAW_DIR) {
      try {
        text = await readFile(path.join(RAW_DIR, 'population-wiki.json'), 'utf8');
        if (text.length > 100) log(`人口 复用原始缓存 ${RAW_DIR}/population-wiki.json`);
        else text = null;
      } catch { text = null; }
    }
    if (!text) text = await fetchText(url, { label: '人口 zh.wikipedia', timeout: 30000, accept: 'application/json' });
    const wiki = JSON.parse(text).parse?.wikitext || '';
    table = parsePopulationTable(wiki);
    if (table.size > 0) {
      const year = [...table.values()][0]?.year;
      source = `zh.wikipedia.org/wiki/${city.populationPage} · ${city.populationTitle}${year ? ` ${year}年末` : ''}`;
      log(`人口表解析成功：${table.size} 个区县${year ? `（${year}年末）` : ''}`);
    } else {
      log('人口表未解析到，全部置 null / 待补');
    }
  } catch (err) {
    log(`人口抓取失败（${err.message}）→ 全部置 null / 待补`);
  }

  // 把人口并进区县图层的 properties（保证每个区县都有三字段）
  for (const f of districtsFC.features) {
    const hit = table.get(f.properties.name);
    f.properties.population = hit ? hit.population : null;
    f.properties.populationUnit = '万人';
    f.properties.populationSource = hit ? source : '待补';
    f.properties.populationYear = hit?.year ?? null;
  }
  return source;
}

async function buildPopulationChoropleth(city, districtsFC, source) {
  const features = districtsFC.features.map((f) => ({
    type: 'Feature',
    properties: {
      name: f.properties.name,
      adcode: f.properties.adcode,
      population: f.properties.population,
      populationUnit: f.properties.populationUnit,
      populationSource: f.properties.populationSource,
      populationYear: f.properties.populationYear,
      bbox: f.properties.bbox,
    },
    geometry: f.geometry,
  }));
  const has = features.filter((f) => typeof f.properties.population === 'number').length;
  return makeFC(features, {
    city: city.code,
    layer: 'districts-population',
    source,
    unit: '万人',
    note: has === features.length ? null : `${features.length - has} 个区县人口待补`,
  });
}

// ---------------------------------------------------------------- 地铁
async function buildSubwayLines(city) {
  const els = await overpass(`[out:json][timeout:180];${city.areaQuery}way["railway"="subway"](area.a);out geom;`, '地铁线路', 'subwayways');
  const features = [];
  for (const el of els) {
    if (el.type !== 'way' || !Array.isArray(el.geometry) || el.geometry.length < 2) continue;
    const coords = simplify(el.geometry.map((g) => [round6(g.lon), round6(g.lat)]), 0.00005);
    const tags = el.tags || {};
    features.push({
      type: 'Feature',
      properties: {
        id: el.id,
        name: tags.name || tags['name:zh'] || null,
        ref: tags.ref || tags.route_ref || null,
        colour: tags.colour || tags.color || null,
        service: tags.service || null,
        tunnel: tags.tunnel || null,
      },
      geometry: { type: 'LineString', coordinates: coords },
    });
  }
  return makeFC(features, { city: city.code, layer: 'subway-lines', source: 'OpenStreetMap / Overpass', segments: true });
}

async function buildSubwayStations(city) {
  const els = await overpass(`[out:json][timeout:180];${city.areaQuery}node["station"="subway"](area.a);out;`, '地铁站', 'stations');
  const features = els
    .filter((el) => el.type === 'node' && Number.isFinite(el.lat) && Number.isFinite(el.lon))
    .map((el) => ({
      type: 'Feature',
      properties: {
        id: el.id,
        name: el.tags?.name || el.tags?.['name:zh'] || null,
        nameEn: el.tags?.['name:en'] || null,
        lines: el.tags?.line || el.tags?.['ref'] || null,
        operator: el.tags?.operator || null,
      },
      geometry: { type: 'Point', coordinates: [round6(el.lon), round6(el.lat)] },
    }))
    .sort((a, b) => (a.properties.name || '').localeCompare(b.properties.name || '', 'zh'));
  return makeFC(features, { city: city.code, layer: 'subway-stations', source: 'OpenStreetMap / Overpass' });
}

// ---------------------------------------------------------------- 道路
async function buildRoads(city) {
  const query = (motorwayOnly) => `[out:json][timeout:180];${city.areaQuery}way["highway"~"${motorwayOnly ? 'motorway' : 'motorway|trunk'}"](area.a);out geom;`;
  const collect = (els) => {
    const features = [];
    for (const el of els) {
      if (el.type !== 'way' || !Array.isArray(el.geometry) || el.geometry.length < 2) continue;
      const coords = simplify(el.geometry.map((g) => [round6(g.lon), round6(g.lat)]), 0.00015);
      const tags = el.tags || {};
      features.push({
        type: 'Feature',
        properties: {
          id: el.id,
          name: tags.name || tags['name:zh'] || null,
          ref: tags.ref || null,
          highway: tags.highway || null,
          lanes: tags.lanes ? Number(tags.lanes) || null : null,
        },
        geometry: { type: 'LineString', coordinates: coords },
      });
    }
    return features;
  };

  let trimmed = null;
  let els = await overpass(query(false), '道路 motorway|trunk', 'roads');
  let features = collect(els);
  let fc = makeFC(features, { city: city.code, layer: 'roads-major', source: 'OpenStreetMap / Overpass' });
  if (Buffer.byteLength(JSON.stringify(fc)) > MAX_LAYER_BYTES) {
    log(`道路 motorway|trunk 超 8MB，降级为仅 motorway`);
    els = await overpass(query(true), '道路 motorway（降级）', 'roads-motorway');
    features = collect(els);
    fc = makeFC(features, { city: city.code, layer: 'roads-major', source: 'OpenStreetMap / Overpass' });
    trimmed = '已裁剪：仅保留 motorway（环路+高速），线路抽稀';
  }
  return { fc, note: trimmed || '已裁剪：仅 motorway|trunk（环路+高速），线路抽稀' };
}

// ---------------------------------------------------------------- POI
const POI_LAYERS = [
  { id: 'poi-hospitals', tag: 'nwr["amenity"="hospital"]', name: '医院', cache: 'hospitals' },
  { id: 'poi-universities', tag: 'nwr["amenity"="university"]', name: '高校', cache: 'universities' },
  { id: 'poi-attractions', tag: 'nwr["tourism"="attraction"]', name: '景点', cache: 'attractions' },
];

async function buildPoi(city, def) {
  const els = await overpass(
    `[out:json][timeout:180];${city.areaQuery}${def.tag}(area.a);out center 300;`,
    `POI ${def.name}`,
    def.cache || def.id.replace(/^poi-/, ''),
  );
  const features = [];
  for (const el of els) {
    const lat = el.lat ?? el.center?.lat;
    const lon = el.lon ?? el.center?.lon;
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    const t = el.tags || {};
    features.push({
      type: 'Feature',
      properties: {
        id: `${el.type}/${el.id}`,
        osmType: el.type,
        name: t.name || t['name:zh'] || null,
        nameEn: t['name:en'] || null,
        kind: t.amenity || t.tourism || null,
        level: t['healthcare:speciality'] || null,
        addr: [t['addr:district'], t['addr:street'], t['addr:housenumber']].filter(Boolean).join('') || null,
        phone: t.phone || t['contact:phone'] || null,
        website: t.website || t['contact:website'] || null,
      },
      geometry: { type: 'Point', coordinates: [round6(lon), round6(lat)] },
    });
  }
  features.sort((a, b) => (a.properties.name || '').localeCompare(b.properties.name || '', 'zh'));
  const fc = makeFC(features.slice(0, 300), {
    city: city.code,
    layer: def.id,
    source: 'OpenStreetMap / Overpass',
    limit: 300,
    truncated: features.length > 300 || els.length >= 300,
  });
  return { fc, note: '已裁剪：单类 POI 上限 300 条（按名称排序）' };
}

// ---------------------------------------------------------------- main
async function main() {
  const args = process.argv.slice(2);
  const cityArg = (args.find((a) => a.startsWith('--city=')) || '--city=beijing').split('=')[1];
  const only = (args.find((a) => a.startsWith('--only=')) || '').split('=')[1];
  const want = only ? new Set(only.split(',').map((s) => s.trim())) : null;
  const city = CITIES[cityArg];
  if (!city) {
    console.error(`不支持的城市：${cityArg}（当前仅 beijing）`);
    process.exit(1);
  }
  const results = [];
  const step = async (key, fn) => {
    if (want && !want.has(key)) return null;
    try {
      return await fn();
    } catch (err) {
      log(`❌ ${key} 失败：${err.message}（保留旧文件，不中断其他图层）`);
      return null;
    }
  };

  // 1. 区县边界（后续人口图层依赖）
  const districts = await step('districts', () => buildDistricts(city));
  let districtsFC = districts;
  if (districtsFC) {
    const popSource = await step('population', () => buildPopulation(city, districtsFC));
    results.push(await writeLayer(city, 'districts', districtsFC));
    const choro = await step('districts-population', () => buildPopulationChoropleth(city, districtsFC, popSource || '待补'));
    if (choro) results.push(await writeLayer(city, 'districts-population', choro));
    if (!want) {
      // 兼容 --only 时未单独指定 districts 的情形
    }
  } else if (want?.has('districts-population')) {
    // 需要区县才能做人口图层：从已有文件读回
    try {
      const prev = JSON.parse(await readFile(path.join(DATA_ROOT, city.code, 'districts.geojson'), 'utf8'));
      const popSource = await buildPopulation(city, prev);
      results.push(await writeLayer(city, 'districts', prev));
      results.push(await writeLayer(city, 'districts-population', await buildPopulationChoropleth(city, prev, popSource)));
    } catch (err) {
      log(`人口图层跳过：${err.message}`);
    }
  }

  const subwayLines = await step('subway-lines', () => buildSubwayLines(city));
  if (subwayLines) results.push(await writeLayer(city, 'subway-lines', subwayLines));

  const stations = await step('subway-stations', () => buildSubwayStations(city));
  if (stations) results.push(await writeLayer(city, 'subway-stations', stations));

  const roads = await step('roads-major', () => buildRoads(city));
  if (roads) results.push(await writeLayer(city, 'roads-major', roads.fc, roads.note));

  for (const def of POI_LAYERS) {
    const poi = await step(def.id, () => buildPoi(city, def));
    if (poi) results.push(await writeLayer(city, def.id, poi.fc, poi.note));
  }

  // 清单：扫描目录，保证 --only 局部重跑不会把清单写残
  const dir = path.join(DATA_ROOT, city.code);
  const { readdir, stat } = await import('node:fs/promises');
  const files = (await readdir(dir)).filter((f) => f.endsWith('.geojson')).sort();
  const layers = [];
  for (const f of files) {
    const full = path.join(dir, f);
    const info = await stat(full);
    let features = null;
    try {
      features = JSON.parse(await readFile(full, 'utf8')).features.length;
    } catch { /* ignore */ }
    const hit = results.find((r) => `${r.layer}.geojson` === f);
    layers.push({ id: f.replace(/\.geojson$/, ''), features, bytes: info.size, note: hit?.note || null });
  }
  const manifest = {
    city: city.code,
    name: city.name,
    adcode: city.adcode,
    generatedAt: new Date().toISOString(),
    layers,
  };
  await writeFile(path.join(dir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  log(`清单 manifest.json（${results.length} 层）`);
  log(`完成，共 ${results.length} 个图层，总耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
