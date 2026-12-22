import { Router } from 'express';
import { withCache } from '../lib/cache.js';
import { headOk, fetchUpstream, UpstreamError } from '../lib/http.js';

// 契约 v1.2：GET /api/precip —— NASA GIBS / GPM IMERG 全球降水强度
// 时间维度用字面量 default（= 最新可用场，GIBS 会自己滚动），带具体日期反而 404。
const MAX_LEVEL = 6;
const TTL_SECONDS = 6 * 60 * 60;
const TEMPLATE =
  'https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/IMERG_Precipitation_Rate/default/default/GoogleMapsCompatible_Level6/{z}/{y}/{x}.png';

// 固定探针：z=2 的 2/1/3 瓦片覆盖东亚，常年有数据（与 satellite 同一探针）
const PROBE_URL = TEMPLATE.replace('{z}', '2').replace('{y}', '1').replace('{x}', '3');

const PAYLOAD = {
  template: TEMPLATE,
  maxLevel: MAX_LEVEL,
  attribution: 'NASA GIBS / GPM IMERG',
  note: '全球降水强度（约 3 小时延迟）',
};

async function probe(url = PROBE_URL) {
  if (await headOk(url, { timeout: 5000 })) return true;
  // GIBS 偶发不支持 HEAD：用 Range GET 再确认一次，避免误判
  try {
    const res = await fetchUpstream(url, { timeout: 5000, headers: { Range: 'bytes=0-0' } });
    return res.ok || res.status === 206;
  } catch {
    return false;
  }
}

/**
 * 探测上游；不可达就抛 UpstreamError（→ 502），**绝不返回坏模板**。
 * probeFn 可注入，供 selftest 覆盖错误分支。
 */
export async function resolvePrecip(probeFn = probe) {
  const ok = await probeFn(PROBE_URL).catch(() => false);
  if (!ok) {
    throw new UpstreamError('NASA GIBS IMERG 降水图层暂不可用', 502);
  }
  return { ...PAYLOAD };
}

const router = Router();

router.get('/', async (req, res, next) => {
  try {
    const { data, cached, stale } = await withCache('precip', TTL_SECONDS, () => resolvePrecip());
    res.setHeader('Cache-Control', 'public, max-age=1800');
    return res.ok(data, { cached, stale });
  } catch (err) {
    return next(err);
  }
});

export { TEMPLATE as PRECIP_TEMPLATE };
export default router;
