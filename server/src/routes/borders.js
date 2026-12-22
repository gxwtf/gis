// GET /api/borders?level=country|province
// 代理阿里 DataV 的中国边界 GeoJSON，返回原样 GeoJSON（不使用统一信封）。
// 进程内缓存保存原始字符串，避免每次回源与重复序列化。
import { Router } from 'express';
import { fetchUpstream, UpstreamError } from '../lib/http.js';

const SOURCES = {
  country: 'https://geo.datav.aliyun.com/areas_v3/bound/100000_full.json',
  province: 'https://geo.datav.aliyun.com/areas_v3/bound/100000.json',
};
const TTL_MS = 24 * 60 * 60 * 1000; // 24h
const CACHE_CONTROL = 'public, max-age=86400';

// level -> { text, fetchedAt, features }
const store = new Map();

async function load(level) {
  const url = SOURCES[level];
  const res = await fetchUpstream(url, {
    timeout: 15000,
    headers: { Accept: 'application/json,application/geo+json,*/*' },
  });
  if (!res.ok) throw new UpstreamError(`upstream ${res.status} for geo.datav.aliyun.com`, res.status);

  let text;
  try {
    text = await res.text();
  } catch (err) {
    throw new UpstreamError(`upstream body read failed: ${err?.message}`, 0);
  }

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new UpstreamError('upstream returned invalid JSON', res.status);
  }
  if (!parsed || parsed.type !== 'FeatureCollection' || !Array.isArray(parsed.features) || parsed.features.length === 0) {
    throw new UpstreamError('upstream returned non-GeoJSON payload', res.status);
  }

  const entry = { text, fetchedAt: Date.now(), features: parsed.features.length };
  store.set(level, entry);
  return entry;
}

function sendGeoJson(res, entry, hit) {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', CACHE_CONTROL);
  res.setHeader('X-GIS-Data-Source', 'aliyun-datav');
  res.setHeader('X-GIS-Cache', hit ? 'hit' : 'miss');
  res.setHeader('X-GIS-Features', String(entry.features));
  res.locals.cached = hit;
  res.status(200).send(entry.text);
}

const router = Router();

router.get('/', async (req, res, next) => {
  const level = req.query.level === undefined || req.query.level === '' ? 'country' : String(req.query.level);
  if (!Object.prototype.hasOwnProperty.call(SOURCES, level)) {
    return res.fail(400, 'BAD_REQUEST', `level 仅支持 country 或 province，收到: ${level}`);
  }

  const hit = store.get(level);
  if (hit && Date.now() - hit.fetchedAt < TTL_MS) {
    return sendGeoJson(res, hit, true);
  }

  try {
    const entry = await load(level);
    return sendGeoJson(res, entry, false);
  } catch (err) {
    return next(err);
  }
});

export default router;
