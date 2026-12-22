import { Router } from 'express';
import { withCache } from '../lib/cache.js';
import { fetchJson } from '../lib/http.js';
import { wmoText, wmoIcon, windDirectionText, aqiLevel } from '../lib/wmo.js';

const FORECAST_URL = 'https://api.open-meteo.com/v1/forecast';
const AIR_URL = 'https://air-quality-api.open-meteo.com/v1/air-quality';
const TTL_SECONDS = 600;
const HOURLY_POINTS = 48;

const CURRENT_FIELDS = [
  'temperature_2m', 'relative_humidity_2m', 'apparent_temperature', 'precipitation',
  'weather_code', 'cloud_cover', 'pressure_msl', 'wind_speed_10m', 'wind_direction_10m',
  'wind_gusts_10m', 'is_day', 'visibility', 'uv_index',
];
const HOURLY_FIELDS = [
  'temperature_2m', 'precipitation_probability', 'precipitation', 'weather_code',
  'wind_speed_10m', 'wind_direction_10m', 'relative_humidity_2m', 'cloud_cover', 'visibility',
];
const DAILY_FIELDS = [
  'weather_code', 'temperature_2m_max', 'temperature_2m_min', 'precipitation_sum',
  'precipitation_probability_max', 'wind_speed_10m_max', 'sunrise', 'sunset',
];
const AIR_FIELDS = [
  'us_aqi', 'pm10', 'pm2_5', 'ozone', 'nitrogen_dioxide', 'sulphur_dioxide', 'carbon_monoxide',
];

function r1(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n * 10) / 10 : null;
}
function int(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n) : null;
}

function buildForecastUrl(lat, lon) {
  const p = new URLSearchParams({
    latitude: String(lat),
    longitude: String(lon),
    current: CURRENT_FIELDS.join(','),
    hourly: HOURLY_FIELDS.join(','),
    daily: DAILY_FIELDS.join(','),
    timezone: 'auto',
    forecast_days: '8',
    wind_speed_unit: 'ms',
  });
  return `${FORECAST_URL}?${p}`;
}

function buildAirUrl(lat, lon) {
  const p = new URLSearchParams({
    latitude: String(lat),
    longitude: String(lon),
    current: AIR_FIELDS.join(','),
    timezone: 'auto',
    forecast_days: '1',
  });
  return `${AIR_URL}?${p}`;
}

function normalizeForecast(raw, reqLat, reqLon) {
  const cur = raw.current || {};
  const h = raw.hourly || {};
  const d = raw.daily || {};

  const hTimes = Array.isArray(h.time) ? h.time : [];
  const startHour = `${String(cur.time || hTimes[0] || '').slice(0, 13)}:00`;
  let start = hTimes.findIndex((t) => t >= startHour);
  if (start < 0) start = 0;
  const end = Math.min(start + HOURLY_POINTS, hTimes.length);
  const pick = (arr) => (Array.isArray(arr) ? arr.slice(start, end) : []);

  const hourlyLen = hTimes.slice(start, end).length;
  // 所有数组强制等长（上游偶发缺字段时补 null）
  const aligned = (arr, mapFn) => {
    const src = pick(arr);
    const out = new Array(hourlyLen);
    for (let i = 0; i < hourlyLen; i += 1) out[i] = i < src.length ? mapFn(src[i]) : null;
    return out;
  };

  const dailyLen = Array.isArray(d.temperature_2m_max) ? d.temperature_2m_max.length : 0;
  const daily = [];
  for (let i = 0; i < Math.min(7, dailyLen); i += 1) {
    const code = d.weather_code?.[i] ?? null;
    daily.push({
      date: d.time?.[i] ?? null,
      weatherCode: code,
      weatherText: wmoText(code),
      weatherIcon: wmoIcon(code),
      tempMax: r1(d.temperature_2m_max?.[i]),
      tempMin: r1(d.temperature_2m_min?.[i]),
      precipitationSum: r1(d.precipitation_sum?.[i]),
      precipitationProbability: int(d.precipitation_probability_max?.[i]),
      windSpeedMax: r1(d.wind_speed_10m_max?.[i]),
      sunrise: d.sunrise?.[i] ?? null,
      sunset: d.sunset?.[i] ?? null,
    });
  }

  const current = {
    time: cur.time ?? null,
    temperature: r1(cur.temperature_2m),
    apparent: r1(cur.apparent_temperature),
    humidity: int(cur.relative_humidity_2m),
    precipitation: r1(cur.precipitation),
    weatherCode: cur.weather_code ?? null,
    weatherText: wmoText(cur.weather_code),
    weatherIcon: wmoIcon(cur.weather_code),
    cloudCover: int(cur.cloud_cover),
    pressure: r1(cur.pressure_msl),
    windSpeed: r1(cur.wind_speed_10m),
    windDirection: int(cur.wind_direction_10m),
    windDirectionText: windDirectionText(cur.wind_direction_10m),
    windGust: r1(cur.wind_gusts_10m),
    visibility: int(cur.visibility),
    isDay: cur.is_day === 1 || cur.is_day === true,
    uvIndex: r1(cur.uv_index),
  };

  return {
    location: {
      lat: Math.round(reqLat * 1e4) / 1e4,
      lon: Math.round(reqLon * 1e4) / 1e4,
      timezone: raw.timezone ?? null,
      elevation: int(raw.elevation),
    },
    current,
    hourly: {
      time: hTimes.slice(start, end),
      temperature: aligned(h.temperature_2m, r1),
      precipitationProbability: aligned(h.precipitation_probability, int),
      precipitation: aligned(h.precipitation, r1),
      weatherCode: aligned(h.weather_code, (v) => v ?? null),
      windSpeed: aligned(h.wind_speed_10m, r1),
      windDirection: aligned(h.wind_direction_10m, int),
      humidity: aligned(h.relative_humidity_2m, int),
      cloudCover: aligned(h.cloud_cover, int),
      visibility: aligned(h.visibility, int),
    },
    daily,
    air: null,
    attribution: 'Weather data by Open-Meteo.com (CC BY 4.0)',
  };
}

function normalizeAir(raw) {
  if (!raw || !raw.current) return null;
  const c = raw.current;
  const aqi = int(c.us_aqi);
  return {
    time: c.time ?? null,
    aqi,
    aqiLevel: aqiLevel(aqi),
    pm25: r1(c.pm2_5),
    pm10: r1(c.pm10),
    ozone: r1(c.ozone),
    no2: r1(c.nitrogen_dioxide),
    so2: r1(c.sulphur_dioxide),
    co: r1(c.carbon_monoxide),
  };
}

async function loadWeather(lat, lon) {
  const [forecast, air] = await Promise.allSettled([
    fetchJson(buildForecastUrl(lat, lon)),
    fetchJson(buildAirUrl(lat, lon)),
  ]);

  if (forecast.status === 'rejected') {
    // 主数据失败 → 走 withCache 的 stale 回退或 502
    throw forecast.reason;
  }

  const payload = normalizeForecast(forecast.value, lat, lon);
  if (air.status === 'fulfilled') {
    payload.air = normalizeAir(air.value);
  } else {
    payload.air = null;
    console.log(JSON.stringify({ level: 'warn', msg: 'air-quality upstream failed', err: String(air.reason?.message || air.reason) }));
  }
  return payload;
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

    const key = `w:${lat.toFixed(2)}:${lon.toFixed(2)}`;
    const { data, cached, stale } = await withCache(key, TTL_SECONDS, () => loadWeather(lat, lon));
    return res.ok(data, { cached, stale });
  } catch (err) {
    return next(err);
  }
});

export default router;
