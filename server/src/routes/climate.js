import { Router } from 'express';
import { withCache } from '../lib/cache.js';
import { fetchJson, UpstreamError } from '../lib/http.js';

/**
 * GET /api/climate?lat=&lon=
 * 长期平均气候（气候态）：Open-Meteo Climate API，1991–2020 年 30 年逐日数据
 * 按自然月聚合 → 12 个月的月平均气温（°C）与月平均降水量（mm/月）。
 *
 * 气候模型网格约 0.25°，请求坐标先吸附到 0.25° 网格，30 天进程内缓存：
 * 同一格点只回源一次，避免浪费上游配额。
 */

const CLIMATE_URL = 'https://climate-api.open-meteo.com/v1/climate';
const MODEL = 'MRI_AGCM3_2_S';
const START_YEAR = 1991;
const END_YEAR = 2020;
const TTL_SECONDS = 30 * 24 * 60 * 60;
const GRID_DEG = 0.25;
const UPSTREAM_TIMEOUT_MS = 25000;

function round4(v) {
  return Math.round(v * 1e4) / 1e4;
}
function r1(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n * 10) / 10 : null;
}
function int(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n) : null;
}
function snap(v) {
  return Math.round(v / GRID_DEG) * GRID_DEG;
}

function buildUrl(lat, lon) {
  const p = new URLSearchParams({
    latitude: String(lat),
    longitude: String(lon),
    start_date: `${START_YEAR}-01-01`,
    end_date: `${END_YEAR}-12-31`,
    models: MODEL,
    daily: 'temperature_2m_mean,precipitation_sum',
    timezone: 'auto',
  });
  return `${CLIMATE_URL}?${p}`;
}

/**
 * 把 30 年逐日数据聚合成 12 个月气候态。
 * 月均温 = 该月所有有效日均温的算术平均；
 * 月降水量 = 该月逐年降水总量（只统计缺测不超过 3 天的年份）的平均。
 */
export function summarizeClimate(raw) {
  const d = raw?.daily || {};
  const times = Array.isArray(d.time) ? d.time : [];
  const temps = Array.isArray(d.temperature_2m_mean) ? d.temperature_2m_mean : [];
  const precs = Array.isArray(d.precipitation_sum) ? d.precipitation_sum : [];
  if (!times.length) throw new UpstreamError('气候上游未返回逐日数据', 502);

  const buckets = Array.from({ length: 12 }, () => ({
    tempSum: 0,
    tempCount: 0,
    yearMonth: new Map(),
  }));

  for (let i = 0; i < times.length; i += 1) {
    const date = String(times[i] || '');
    const month = Number(date.slice(5, 7));
    const year = date.slice(0, 4);
    if (!(month >= 1 && month <= 12) || !year) continue;
    const b = buckets[month - 1];

    const tv = Number(temps[i]);
    if (Number.isFinite(tv)) {
      b.tempSum += tv;
      b.tempCount += 1;
    }
    const pv = Number(precs[i]);
    if (Number.isFinite(pv)) {
      const cur = b.yearMonth.get(year) || { sum: 0, days: 0 };
      cur.sum += pv;
      cur.days += 1;
      b.yearMonth.set(year, cur);
    }
  }

  const months = buckets.map((b, i) => {
    let precipTotal = 0;
    let precipYears = 0;
    for (const [, v] of b.yearMonth) {
      // 该年该月至少有 25 天数据才计入，避免把缺测月份当成少雨
      if (v.days >= 25) {
        precipTotal += v.sum;
        precipYears += 1;
      }
    }
    return {
      month: i + 1,
      temperature: b.tempCount ? r1(b.tempSum / b.tempCount) : null,
      precipitation: precipYears ? r1(precipTotal / precipYears) : null,
    };
  });

  let tempSum = 0;
  let tempCount = 0;
  for (let i = 0; i < times.length; i += 1) {
    const tv = Number(temps[i]);
    if (Number.isFinite(tv)) {
      tempSum += tv;
      tempCount += 1;
    }
  }
  const validMonths = months.filter((m) => m.precipitation !== null);
  const annualPrecip = validMonths.length
    ? validMonths.reduce((s, m) => s + m.precipitation, 0)
    : null;

  return {
    months,
    annual: {
      temperature: tempCount ? r1(tempSum / tempCount) : null,
      precipitation: annualPrecip === null ? null : r1(annualPrecip),
    },
  };
}

function normalize(raw, reqLat, reqLon) {
  const { months, annual } = summarizeClimate(raw);
  return {
    location: {
      lat: round4(reqLat),
      lon: round4(reqLon),
      gridLat: Number.isFinite(Number(raw.latitude)) ? round4(Number(raw.latitude)) : null,
      gridLon: Number.isFinite(Number(raw.longitude)) ? round4(Number(raw.longitude)) : null,
      timezone: raw.timezone ?? null,
      elevation: int(raw.elevation),
    },
    period: { startYear: START_YEAR, endYear: END_YEAR, years: END_YEAR - START_YEAR + 1 },
    model: MODEL,
    months,
    annual,
    attribution: 'Climate data by Open-Meteo.com (CC BY 4.0), 1991–2020 climatology',
  };
}

const inflight = new Map();

async function loadClimate(gridLat, gridLon, reqLat, reqLon) {
  const key = `${gridLat.toFixed(2)}:${gridLon.toFixed(2)}`;
  const running = inflight.get(key);
  if (running) return running;
  const job = (async () => {
    const raw = await fetchJson(buildUrl(gridLat, gridLon), { timeout: UPSTREAM_TIMEOUT_MS });
    if (raw?.error) {
      throw new UpstreamError(`气候上游错误：${raw.reason || 'unknown'}`, 502);
    }
    return normalize(raw, reqLat, reqLon);
  })();
  inflight.set(key, job);
  try {
    return await job;
  } finally {
    inflight.delete(key);
  }
}

const router = Router();

router.get('/', async (req, res, next) => {
  try {
    const latRaw = req.query.lat;
    const lonRaw = req.query.lon;
    const lat = Number(latRaw);
    const lon = Number(lonRaw);
    if (latRaw === undefined || lonRaw === undefined || latRaw === '' || lonRaw === ''
      || !Number.isFinite(lat) || !Number.isFinite(lon)) {
      return res.fail(400, 'BAD_REQUEST', '参数 lat / lon 必填且必须为数字');
    }
    if (lat < -90 || lat > 90 || lon < -180 || lon > 180) {
      return res.fail(400, 'BAD_REQUEST', 'lat 需在 -90..90，lon 需在 -180..180 之间');
    }

    const gridLat = Number(snap(lat).toFixed(2));
    const gridLon = Number(snap(lon).toFixed(2));
    const key = `climate:${gridLat.toFixed(2)}:${gridLon.toFixed(2)}`;
    const { data, cached, stale } = await withCache(
      key,
      TTL_SECONDS,
      () => loadClimate(gridLat, gridLon, lat, lon),
    );
    return res.ok(data, { cached, stale });
  } catch (err) {
    return next(err);
  }
});

export default router;
