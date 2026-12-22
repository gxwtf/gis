// 契约 v1.5 · G. GET /api/field
// 实时气象场网格：用 Open-Meteo 多坐标 current 一次取一片，返回 ny 行 × nx 列。
// 陆地一片（bundle）含 4 个变量，按 bbox+step 缓存，temp/pressure/wind 三个 var 共用一次回源。
// 海表温度走独立的海洋产品（marine-api）与独立缓存，绝不和陆地 bundle 混用。
// 行 0 = 最南（lat1），列 0 = 最西（lon1）；缺测为 null（不是字符串）。
import { Router } from 'express';
import { withCache } from '../lib/cache.js';
import { fetchUpstream, UpstreamError } from '../lib/http.js';

const BASE_URL = 'https://api.open-meteo.com/v1/forecast';
const CURRENT_FIELDS = ['temperature_2m', 'pressure_msl', 'wind_speed_10m', 'wind_direction_10m'];

// 海洋产品：只有海上有值，陆地一律返回 sea_surface_temperature=null（正是等值线需要的行为）
const OCEAN_BASE_URL = 'https://marine-api.open-meteo.com/v1/marine';
const OCEAN_FIELDS = ['sea_surface_temperature'];

const DEFAULT_BBOX = [73, 15, 136, 55];
// 契约默认仍是 step=3（前端会显式传），服务端未传 step 时用更粗的 4：
// 16×11=176 个坐标，一次上游就能取完，省额度。
const DEFAULT_STEP = 4;
const MIN_STEP = 1.5;
const MAX_STEP = 8;
const MAX_POINTS = 900; // nx*ny 上限，超出 400
// 单次上游请求点数：Open-Meteo 一次可吃几百个坐标，308 点（step=3）走一次请求即可，
// 这样「冷启动 3 个 var」只算 1 次上游。超 600 才分片。
const CHUNK_POINTS = 600;
// 海洋产品对单请求坐标数更敏感（20 点 1.2s），分批小一些、并发打满下游也没意义
const OCEAN_CHUNK_POINTS = 200;
const MAX_SPAN = 120; // 经纬跨度上限（度）
const TTL_SECONDS = 20 * 60;
const OCEAN_TTL_SECONDS = 30 * 60;
const UPSTREAM_TIMEOUT_MS = 20000;

const VAR_META = {
  temp: { unit: '°C', label: '2 米气温', field: 'temperature_2m', ocean: false },
  pressure: { unit: 'hPa', label: '海平面气压', field: 'pressure_msl', ocean: false },
  wind: { unit: 'm/s', label: '10 米风速', field: 'wind_speed_10m', ocean: false },
  sst: { unit: '°C', label: '海表温度', field: 'sea_surface_temperature', ocean: true },
};

const NOTE = '实时（模型插值），约 15 分钟更新';
const OCEAN_NOTE = '来自 Open-Meteo Marine 模型，陆地无数据（null）；等值线只覆盖海洋';

// 注意：Number(null) === 0，必须先挡掉 null/空串，否则缺测会被写成 0
function r1(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n * 10) / 10 : null;
}
function r2(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
}

class BadRequest extends Error {
  constructor(message) {
    super(message);
    this.name = 'BadRequest';
  }
}

function parseNum(raw, label) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return null;
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new BadRequest(`${label} 不是合法数字`);
  return n;
}

/** 解析并校验 query；非法 → BadRequest（路由里转 400 BAD_REQUEST） */
export function parseFieldQuery(query = {}) {
  const rawVar = query.var === undefined ? 'temp' : String(query.var).trim().toLowerCase();
  if (!VAR_META[rawVar]) throw new BadRequest('var 只能是 temp / pressure / wind / sst');
  const varName = rawVar;

  let bbox = DEFAULT_BBOX;
  if (query.bbox !== undefined && String(query.bbox).trim() !== '') {
    const parts = String(query.bbox).split(',').map((s) => Number(s.trim()));
    if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) {
      throw new BadRequest('bbox 必须是 lon1,lat1,lon2,lat2 四个数字');
    }
    bbox = parts;
  }
  const [lon1, lat1, lon2, lat2] = bbox;
  if (lon1 < -180 || lon1 > 180 || lon2 < -180 || lon2 > 180) throw new BadRequest('bbox 经度必须在 -180..180');
  if (lat1 < -90 || lat1 > 90 || lat2 < -90 || lat2 > 90) throw new BadRequest('bbox 纬度必须在 -90..90');
  if (!(lon1 < lon2)) throw new BadRequest('bbox 需满足 lon1 < lon2');
  if (!(lat1 < lat2)) throw new BadRequest('bbox 需满足 lat1 < lat2');

  const spanLon = lon2 - lon1;
  const spanLat = lat2 - lat1;
  if (spanLon > MAX_SPAN || spanLat > MAX_SPAN) {
    throw new BadRequest(`bbox 跨度不得超过 ${MAX_SPAN}°（当前 ${r2(spanLon)}×${r2(spanLat)}）`);
  }

  const stepRaw = parseNum(query.step, 'step');
  const step = stepRaw === null ? DEFAULT_STEP : stepRaw;
  if (!(step >= MIN_STEP && step <= MAX_STEP)) {
    throw new BadRequest(`step 必须在 ${MIN_STEP} ~ ${MAX_STEP} 度之间`);
  }

  // 端点对齐：格点均匀铺满 bbox（首点=lon1/lat1，末点=lon2/lat2），
  // 因此 nx/ny 与 step 只是近似关系（40°/3 → 14 行）。
  const nx = Math.floor(spanLon / step + 1e-9) + 1;
  const ny = Math.floor(spanLat / step + 1e-9) + 1;
  if (nx * ny > MAX_POINTS) {
    throw new BadRequest(`格点数 ${nx}×${ny}=${nx * ny} 超过上限 ${MAX_POINTS}，请增大 step 或缩小 bbox`);
  }

  return { var: varName, bbox, step, nx, ny };
}

function buildUrl(points, source = 'land') {
  const ocean = source === 'ocean';
  const p = new URLSearchParams({
    latitude: points.map((pt) => pt.lat.toFixed(3)).join(','),
    longitude: points.map((pt) => pt.lon.toFixed(3)).join(','),
    current: ocean ? OCEAN_FIELDS.join(',') : CURRENT_FIELDS.join(','),
    timezone: 'UTC',
  });
  if (!ocean) p.set('wind_speed_unit', 'ms');
  return `${ocean ? OCEAN_BASE_URL : BASE_URL}?${p.toString()}`;
}

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/**
 * 取一片点的 current。Open-Meteo 免费额度是「每分钟 600 次 = 600 个坐标」，
 * 一片 300 点的大网格连打两次就会 429；这里按 Retry-After 退避重试一次，
 * 重试仍失败则明确报 502（由 withCache 决定是否回退旧缓存）。
 */
async function requestChunk(url, attempt = 0) {
  const res = await fetchUpstream(url, { timeout: UPSTREAM_TIMEOUT_MS });
  if (res.status === 429) {
    const retryAfter = Number(res.headers.get('retry-after'));
    const waitMs = Number.isFinite(retryAfter) ? Math.min(Math.max(retryAfter, 1), 15) * 1000 : 8000;
    if (attempt < 1) {
      await sleep(waitMs);
      return requestChunk(url, attempt + 1);
    }
    throw new UpstreamError('Open-Meteo 配额不足（429），请稍后重试', 502);
  }
  if (!res.ok) {
    throw new UpstreamError(`upstream ${res.status} for api.open-meteo.com`, res.status);
  }
  try {
    return await res.json();
  } catch {
    throw new UpstreamError('Open-Meteo 返回非法 JSON', res.status);
  }
}

async function fetchPoints(points, source = 'land') {
  const raw = await requestChunk(buildUrl(points, source));
  const arr = Array.isArray(raw) ? raw : [raw];
  if (arr.length !== points.length) {
    throw new UpstreamError('Open-Meteo 返回点数与请求不一致', 502);
  }
  return arr;
}

/** 按 CHUNK_POINTS 分批并发取数，返回与 points 同序的 current 数组 */
async function fetchGrid(lat1, lon1, dLat, dLon, nx, ny, source = 'land') {
  const ocean = source === 'ocean';
  const chunkSize = ocean ? OCEAN_CHUNK_POINTS : CHUNK_POINTS;
  const points = [];
  for (let j = 0; j < ny; j += 1) {
    const lat = ny === 1 ? lat1 : lat1 + dLat * j;
    for (let i = 0; i < nx; i += 1) {
      const lon = nx === 1 ? lon1 : lon1 + dLon * i;
      points.push({ lat, lon });
    }
  }
  const chunks = [];
  for (let k = 0; k < points.length; k += chunkSize) {
    chunks.push(points.slice(k, k + chunkSize));
  }
  const t0 = Date.now();
  const results = await Promise.all(chunks.map((c) => fetchPoints(c, source)));
  // 一条 bundle = 一次回源（陆地一次请求带回 4 个变量），日志里只应出现这一条。
  console.log(JSON.stringify({
    level: 'info',
    ts: new Date().toISOString(),
    msg: ocean ? 'upstream open-meteo marine bundle' : 'upstream open-meteo field bundle',
    source: ocean ? 'marine' : 'forecast',
    coords: points.length,
    chunks: chunks.length,
    vars: ocean ? OCEAN_FIELDS.length : CURRENT_FIELDS.length,
    ms: Date.now() - t0,
  }));
  return results.flat();
}

/** 纯函数：把上游 current 数组整理成契约 payload（供 selftest 注入 fixture） */
export function buildFieldPayload({ varName, bbox, step, nx, ny, currents }) {
  const meta = VAR_META[varName];
  const values = [];
  const u = [];
  const v = [];
  let time = null;

  for (let j = 0; j < ny; j += 1) {
    const rowV = [];
    const rowU = [];
    const rowW = [];
    for (let i = 0; i < nx; i += 1) {
      const cur = currents[j * nx + i]?.current || {};
      if (!time && typeof cur.time === 'string' && cur.time.length >= 16) time = cur.time.slice(0, 16);
      const speed = r1(cur[meta.field]);
      rowV.push(speed);
      if (varName === 'wind') {
        const dir = Number(cur.wind_direction_10m);
        if (speed === null || !Number.isFinite(dir)) {
          rowU.push(null);
          rowW.push(null);
        } else {
          const rad = (dir * Math.PI) / 180;
          // 气象风向是「风来的方向」：北风(0°)吹向南 → v<0
          rowU.push(r2(-speed * Math.sin(rad)));
          rowW.push(r2(-speed * Math.cos(rad)));
        }
      }
    }
    values.push(rowV);
    if (varName === 'wind') {
      u.push(rowU);
      v.push(rowW);
    }
  }

  // min/max 忽略 null
  let min = null;
  let max = null;
  for (const row of values) {
    for (const val of row) {
      if (val === null) continue;
      if (min === null || val < min) min = val;
      if (max === null || val > max) max = val;
    }
  }

  const payload = {
    var: varName,
    unit: meta.unit,
    label: meta.label,
    bbox,
    step,
    nx,
    ny,
    time: time || new Date().toISOString().slice(0, 16),
    source: 'Open-Meteo',
    values,
  };
  if (varName === 'wind') {
    payload.u = u;
    payload.v = v;
  }
  payload.min = min;
  payload.max = max;
  payload.note = varName === 'sst' ? OCEAN_NOTE : NOTE;
  return payload;
}

export function buildFieldPayloadFromParams(params, currents) {
  const { var: varName, bbox, step, nx, ny } = params;
  return buildFieldPayload({ varName, bbox, step, nx, ny, currents });
}

// 同一 bbox+step 的并发请求只回源一次：in-flight promise 复用。
const bundleInFlight = new Map();

/**
 * 一份 bundle 服务 temp/pressure/wind 三个 var；sst 走独立海洋 bundle。
 * 缓存 key = field-bundle:{bbox}:{step}，TTL 20 分钟（withCache 带 stale-while-error）；
 * 海洋 key = field-bundle-ocean:{bbox}:{step}，TTL 30 分钟，绝不复用陆地数据。
 * 返回 { currents, cached, stale }
 */
export async function fetchBundle(params, fetchFn = fetchGrid) {
  const { var: varName, bbox, step, nx, ny } = params;
  const ocean = Boolean(VAR_META[varName]?.ocean);
  const key = `${ocean ? 'field-bundle-ocean' : 'field-bundle'}:${bbox.join(',')}:${step}`;
  const ttl = ocean ? OCEAN_TTL_SECONDS : TTL_SECONDS;

  const inflight = bundleInFlight.get(key);
  if (inflight) {
    const shared = await inflight;
    return { ...shared, cached: true }; // 共用别人那一次回源，不额外打上游
  }

  const task = (async () => {
    const [lon1, lat1, lon2, lat2] = bbox;
    const dLat = ny === 1 ? 0 : (lat2 - lat1) / (ny - 1);
    const dLon = nx === 1 ? 0 : (lon2 - lon1) / (nx - 1);
    const source = ocean ? 'ocean' : 'land';
    const { data, cached, stale } = await withCache(key, ttl, async () => {
      const currents = await fetchFn(lat1, lon1, dLat, dLon, nx, ny, source);
      if (!Array.isArray(currents) || currents.length !== nx * ny) {
        throw new UpstreamError('气象场数据不完整', 502);
      }
      return currents;
    });
    return { currents: data, cached, stale };
  })();

  bundleInFlight.set(key, task);
  try {
    return await task;
  } finally {
    bundleInFlight.delete(key);
  }
}

export async function resolveField(params, fetchFn = fetchGrid) {
  const { currents } = await fetchBundle(params, fetchFn);
  return buildFieldPayloadFromParams(params, currents);
}

const router = Router();

router.get('/', async (req, res, next) => {
  let params;
  try {
    params = parseFieldQuery(req.query);
  } catch (err) {
    if (err instanceof BadRequest) return res.fail(400, 'BAD_REQUEST', err.message);
    return next(err);
  }
  try {
    // 缓存/去重都在 bundle 层（按 bbox+step）。陆地三 var 共用同一份数据，sst 用自己的海洋 bundle。
    const { currents, cached, stale } = await fetchBundle(params);
    const data = buildFieldPayloadFromParams(params, currents);
    const maxAge = params.var === 'sst' ? 1800 : 600;
    res.setHeader('Cache-Control', `public, max-age=${maxAge}`);
    return res.ok(data, { cached, stale });
  } catch (err) {
    return next(err);
  }
});

export default router;
