import { Router } from 'express';
import { withCache } from '../lib/cache.js';
import { fetchJson, UpstreamError } from '../lib/http.js';
import { searchLocal } from '../lib/geo.js';
import { translatePlaceNames } from '../lib/translate.js';

const PHOTON_URL = 'https://photon.komoot.io/api/';
const TTL_SECONDS = 60 * 60;

function normalizePhoton(feature) {
  const props = feature.properties || {};
  const coords = feature.geometry?.coordinates;
  if (!Array.isArray(coords) || coords.length < 2) return null;
  const name = props.name || props.street || props.city || props.county || props.state || props.country;
  if (!name) return null;
  const parts = [];
  const seen = new Set();
  for (const p of [props.name, props.street, props.city, props.county, props.state, props.country]) {
    if (!p) continue;
    const k = String(p).toLowerCase();
    if (seen.has(k) || k === String(name).toLowerCase()) {
      if (!parts.length && k === String(name).toLowerCase()) parts.push(p);
      continue;
    }
    seen.add(k);
    parts.push(p);
  }
  return {
    name: String(name),
    displayName: parts.join(', '),
    countryCode: props.countrycode ? String(props.countrycode).toUpperCase() : null,
    lat: Math.round(Number(coords[1]) * 1e5) / 1e5,
    lon: Math.round(Number(coords[0]) * 1e5) / 1e5,
    type: props.type || props.osm_value || 'place',
  };
}

/** 外国搜索结果翻译成中文；已是中文的条目由 translatePlaceNames 原样跳过 */
async function translateResults(list) {
  if (!list.length) return list;
  const texts = [];
  const codes = [];
  for (const r of list) {
    texts.push(r.name, r.displayName || '');
    codes.push(r.countryCode, r.countryCode);
  }
  let translated = texts;
  try {
    translated = await translatePlaceNames(texts, codes);
  } catch (err) {
    console.log(JSON.stringify({ level: 'warn', msg: 'geocode translate failed', err: String(err?.message || err) }));
  }
  return list.map((r, i) => {
    const name = translated[i * 2] || r.name;
    const displayName = translated[i * 2 + 1] || r.displayName;
    return {
      ...r,
      name,
      displayName,
      originalName: r.name,
      originalDisplayName: r.displayName,
      translated: name !== r.name || displayName !== r.displayName,
    };
  });
}

async function searchPhoton(q, limit) {
  const url = `${PHOTON_URL}?q=${encodeURIComponent(q)}&limit=${limit}`;
  const raw = await fetchJson(url);
  if (!Array.isArray(raw?.features)) {
    throw new UpstreamError('photon returned unexpected payload');
  }
  const list = raw.features.map(normalizePhoton).filter(Boolean).slice(0, limit);
  return translateResults(list);
}

const router = Router();

router.get('/', async (req, res, next) => {
  try {
    const q = String(req.query.q ?? '').trim();
    const limitRaw = Number(req.query.limit);
    const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(Math.trunc(limitRaw), 1), 20) : 6;

    if (!q) return res.ok([]);

    // 1) 本地索引优先（中文地名精确/前缀），结果同样进缓存以复用
    const local = searchLocal(q, limit);
    if (local.results.length) {
      const localKey = `gl:${q.toLowerCase()}:${limit}`;
      const hit = await withCache(localKey, TTL_SECONDS, async () => local.results);
      return res.ok(hit.data, { cached: hit.cached, stale: hit.stale });
    }

    // 2) 回退 Photon
    const key = `g:${q.toLowerCase()}:${limit}`;
    const { data, cached, stale } = await withCache(key, TTL_SECONDS, () => searchPhoton(q, limit));
    return res.ok(data, { cached, stale });
  } catch (err) {
    return next(err);
  }
});

export default router;
