// GET /api/radar —— RainViewer 雷达实况 + 预报帧。
// frames 合并 radar.past（实况）与 radar.nowcast（预报），按时间升序，type 区分。
import { Router } from 'express';
import { withCache } from '../lib/cache.js';
import { fetchJson } from '../lib/http.js';

const SOURCE_URL = 'https://api.rainviewer.com/public/weather-maps.json';
const TTL_SECONDS = 300;

export function normalize(raw) {
  const radar = raw?.radar || {};
  const frames = [];
  const seen = new Set();

  const push = (item, type) => {
    if (!item?.path || !item?.time) return;
    const time = Number(item.time);
    if (!Number.isFinite(time)) return;
    const key = `${type}:${item.path}`;
    if (seen.has(key)) return;
    seen.add(key);
    frames.push({ time, path: String(item.path), type });
  };

  for (const item of Array.isArray(radar.past) ? radar.past : []) push(item, 'past');
  // nowcast 为预报帧，上游通常 3 帧；缺失时退化为纯 past，不视为错误。
  for (const item of Array.isArray(radar.nowcast) ? radar.nowcast : []) push(item, 'nowcast');

  frames.sort((a, b) => a.time - b.time);

  return {
    host: raw?.host || 'https://tilecache.rainviewer.com',
    generated: raw?.generated ?? null,
    frames,
    attribution: 'Radar © RainViewer',
  };
}

const router = Router();

router.get('/', async (req, res, next) => {
  try {
    const { data, cached, stale } = await withCache('radar', TTL_SECONDS, async () => normalize(await fetchJson(SOURCE_URL)));
    res.locals.frameCount = data.frames.length;
    return res.ok(data, { cached, stale });
  } catch (err) {
    return next(err);
  }
});

export default router;
