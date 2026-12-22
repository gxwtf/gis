import { Router } from 'express';
import { withCache, cache } from '../lib/cache.js';
import { fetchJson, UpstreamError } from '../lib/http.js';
import { nearestLocal } from '../lib/geo.js';
import { detectLanguage, isAlreadyChinese, translatePlaceNames } from '../lib/translate.js';

/**
 * GET /api/reverse?lat=&lon=
 * 逆地理编码：坐标 → 人类可读的中文地名。
 * 用户点地球打标记时用，所以必须快（命中缓存 <5ms）且永不空回。
 */

const PHOTON_REVERSE = 'https://photon.komoot.io/reverse';
const BIGDATACLOUD_REVERSE = 'https://api.bigdatacloud.net/data/reverse-geocode-client';
const TTL_SECONDS = 60 * 60;
// 本地政区索引只覆盖中国：只有确认在中国境内、或离最近政区中心非常近时才允许兜底
const LOCAL_FALLBACK_MAX_KM = 30;

function round(v, n = 5) {
  const f = 10 ** n;
  return Math.round(v * f) / f;
}

/** Photon 结果 → 契约形状 */
function normalize(feature, lat, lon) {
  const p = feature?.properties || {};
  const name =
    p.name || p.street || p.locality || p.district || p.city || p.county || p.state || p.country || null;
  const parts = [];
  const seen = new Set();
  for (const v of [p.name, p.street, p.district, p.county, p.city, p.state, p.country]) {
    if (!v) continue;
    const k = String(v).trim();
    if (!k || seen.has(k)) continue;
    seen.add(k);
    parts.push(k);
  }
  return {
    name: name ? String(name) : `${lat.toFixed(3)}, ${lon.toFixed(3)}`,
    displayName: parts.join(', ') || null,
    city: p.city || p.county || null,
    district: p.district || p.locality || null,
    state: p.state || null,
    country: p.country || null,
    countryCode: p.countrycode ? String(p.countrycode).toUpperCase() : null,
    street: p.street || null,
    lat,
    lon,
    source: 'photon',
  };
}

/** 兜底：本地行政区划索引里找一个最近的政区名（仅中国境内） */
function localFallback(lat, lon, allow = false) {
  // 用「北京」「上海」这类城市名做一次前缀匹配不现实，改为遍历索引找最近中心点
  const near = nearestLocal(lon, lat);
  if (allow && near && near.distanceKm <= LOCAL_FALLBACK_MAX_KM) {
    const { name, level, distanceKm } = near;
    return {
      name: `${name}附近`,
      displayName: `${name} 周边约 ${Math.round(distanceKm)} 公里`,
      city: level === 'city' ? name : null,
      district: level === 'district' ? name : null,
      state: null,
      country: '中国',
      lat,
      lon,
      source: 'local-index',
    };
  }
  return {
    name: `${lat.toFixed(3)}, ${lon.toFixed(3)}`,
    displayName: null,
    city: null,
    district: null,
    state: null,
    country: null,
    lat,
    lon,
    source: 'coordinate',
  };
}

/** BigDataCloud 结果 → 契约形状（全球覆盖，中文行政区名） */
function normalizeBigDataCloud(raw, lat, lon) {
  const d = raw || {};
  const countryCode = String(d.countryCode || '').toUpperCase() || null;
  const country = d.countryName || null;
  const state = d.principalSubdivision || null;
  const city = d.city || null;
  const locality = d.locality || null;
  const name = city || locality || state || country || null;
  const parts = [];
  const seen = new Set();
  for (const v of [locality, city, state, country]) {
    if (!v) continue;
    const k = String(v).trim();
    if (!k || seen.has(k)) continue;
    seen.add(k);
    parts.push(k);
  }
  return {
    name: name ? String(name) : `${lat.toFixed(3)}, ${lon.toFixed(3)}`,
    displayName: parts.join(', ') || null,
    city,
    district: locality,
    state,
    country,
    countryCode,
    lat,
    lon,
    source: 'bigdatacloud',
  };
}

function isChinaCountry(country) {
  const s = String(country || '').trim();
  return /^(中国|中华人民共和国|China|People's Republic of China|PRC)$/i.test(s);
}

function isChinaResult(result, countryCode) {
  if (countryCode) return countryCode === 'CN';
  return isChinaCountry(result?.country);
}

/**
 * 外国地点：把 Photon 的原文（name / displayName）翻译成中文。
 * 保留 originalName / originalDisplayName 供前端展示原文；
 * 行政区字段优先用 BigDataCloud 的中文名（如 Tokyo→东京都、Paris→巴黎）。
 */
async function translateReverse(photon, bdc, countryCode) {
  const texts = [photon.name, photon.displayName || ''];
  let translated = texts;
  try {
    translated = await translatePlaceNames(texts, [countryCode, countryCode]);
  } catch (err) {
    console.log(JSON.stringify({ level: 'warn', msg: 'reverse translate failed', err: String(err?.message || err) }));
  }
  let name = (translated[0] || photon.name || '').trim();
  let displayName = (translated[1] || photon.displayName || '').trim();
  // LLM / MyMemory 都失败时，用 BigDataCloud 的中文行政区名兜底
  if (bdc && (name === photon.name || !name)) {
    if (bdc.name && (!displayName || displayName === photon.displayName || !/\p{Script=Han}/u.test(displayName))) {
      name = bdc.name;
      displayName = bdc.displayName || bdc.name;
    }
  }
  if (!displayName) displayName = name;

  const city = bdc?.city || photon.city || null;
  const district = bdc?.district || photon.district || null;
  const state = bdc?.state || photon.state || null;
  const country = bdc?.country || photon.country || null;

  return {
    ...photon,
    name,
    displayName,
    city,
    district,
    state,
    country,
    countryCode,
    originalName: photon.name,
    originalDisplayName: photon.displayName,
    translated: name !== photon.name || displayName !== photon.displayName,
    language: detectLanguage(photon.name || photon.displayName || '', countryCode),
    source: photon.source || 'photon',
  };
}

async function fetchPhoton(lat, lon) {
  const url = `${PHOTON_REVERSE}?lat=${lat}&lon=${lon}&limit=1`;
  const raw = await fetchJson(url);
  return Array.isArray(raw?.features) ? raw.features[0] || null : null;
}

async function fetchBigDataCloud(lat, lon) {
  const p = new URLSearchParams({
    latitude: String(lat),
    longitude: String(lon),
    localityLanguage: 'zh-Hans',
  });
  let raw;
  try {
    raw = await fetchJson(`${BIGDATACLOUD_REVERSE}?${p}`, { timeout: 8000 });
  } catch (err) {
    // 偶发超时/限流：退避一次再试
    await new Promise((r) => { setTimeout(r, 400); });
    raw = await fetchJson(`${BIGDATACLOUD_REVERSE}?${p}`, { timeout: 8000 });
  }
  if (!raw || raw.error) return null;
  if (!raw.countryName && !raw.city && !raw.locality && !raw.principalSubdivision) return null;
  return normalizeBigDataCloud(raw, lat, lon);
}

const router = Router();

router.get('/', async (req, res, next) => {
  try {
    const lat = Number(req.query.lat);
    const lon = Number(req.query.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
      return res.fail(400, 'BAD_REQUEST', 'lat 与 lon 必填且须为数字');
    }
    if (lat < -90 || lat > 90 || lon < -180 || lon > 180) {
      return res.fail(400, 'BAD_REQUEST', 'lat 需在 -90..90，lon 需在 -180..180 之间');
    }

    const key = `rev:${round(lat, 4)}:${round(lon, 4)}`;
    const hit = await withCache(key, TTL_SECONDS, async () => {
      let photonResult = null;
      let bdc = null;
      try {
        const [photonRes, bdcRes] = await Promise.allSettled([
          fetchPhoton(lat, lon),
          fetchBigDataCloud(lat, lon),
        ]);
        if (photonRes.status === 'fulfilled' && photonRes.value) {
          photonResult = normalize(photonRes.value, round(lat, 5), round(lon, 5));
        }
        if (bdcRes.status === 'fulfilled') bdc = bdcRes.value;
      } catch (err) {
        if (!(err instanceof UpstreamError)) throw err;
      }

      const countryCode = photonResult?.countryCode || bdc?.countryCode || null;

      // Photon 有细粒度结果（街道/区县）：中国境内直接用，外国地点翻译成中文
      if (photonResult && (photonResult.city || photonResult.district)) {
        if (isChinaResult(photonResult, countryCode)) {
          return { ...photonResult, countryCode };
        }
        return translateReverse(photonResult, bdc, countryCode);
      }

      // 国际兜底：BigDataCloud 覆盖全球，能给出中文国名/一级行政区/城市
      if (bdc) {
        // 中国境内且上游只给了粗粒度时，本地行政区划索引更贴近用户习惯
        if (isChinaCountry(bdc.country) && !bdc.city && !bdc.district) {
          const local = localFallback(lat, lon, true);
          if (local.source === 'local-index') return local;
        }
        // BigDataCloud 的国名/省名已是中文，但街区/街道名可能仍是外文（如 Quartier Notre-Dame）
        if (!isChinaCountry(bdc.country)
          && !isAlreadyChinese(bdc.displayName || bdc.name || '', bdc.countryCode)) {
          return translateReverse(bdc, null, bdc.countryCode);
        }
        return bdc;
      }

      // 两个国际上游都没结果：只有确认靠近中国政区中心（≤30km）才用本地索引，
      // 否则返回坐标，避免把外国地点误报成中国某地区附近。
      if (photonResult) {
        if (isChinaResult(photonResult, countryCode)) return { ...photonResult, countryCode };
        return translateReverse(photonResult, bdc, countryCode);
      }
      return localFallback(lat, lon, true);
    });

    // 两个上游都失败时只缓存 60 秒，避免一次抖动让坐标结果锁死一小时
    if (hit.data?.source === 'coordinate') cache.set(key, hit.data, 60);
    return res.ok(hit.data, { cached: hit.cached, stale: hit.stale });
  } catch (err) {
    return next(err);
  }
});

export default router;
