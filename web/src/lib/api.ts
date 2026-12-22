import { CITY_CODE, type CityGeoJson, type CityLayerItem } from './city';
import type {
  AppConfig,
  BasemapDesc,
  ClimateData,
  Envelope,
  FieldData,
  ReverseResult,
  GeoJsonFeatureCollection,
  GeoResult,
  LayerCatalogItem,
  PrecipData,
  RadarData,
  SatelliteData,
  WeatherData,
} from './types';

/**
 * 全部走同源相对路径（子路径部署安全），禁止写死域名。
 * apiUrl('borders?level=country') → `${BASE_URL}api/borders?level=country`
 */
const base = import.meta.env.BASE_URL;
const apiUrl = (path: string) => `${base}api/${path}`;

/** VITE_MOCK=1 时使用本地假数据（默认关闭，直连真实接口） */
export const MOCK = import.meta.env.VITE_MOCK === '1';

export class ApiError extends Error {
  code: string;
  status: number;
  constructor(message: string, code = 'UNKNOWN', status = 0) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

async function request<T>(path: string, timeoutMs = 12000): Promise<T> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  let res: Response;
  try {
    res = await fetch(apiUrl(path), {
      signal: ctl.signal,
      headers: { Accept: 'application/json' },
      credentials: 'same-origin',
    });
  } catch (e) {
    clearTimeout(timer);
    if ((e as Error).name === 'AbortError') throw new ApiError('请求超时，请重试', 'TIMEOUT');
    throw new ApiError('网络不可用，请检查连接', 'NETWORK');
  }
  clearTimeout(timer);

  let body: Envelope<T> | null = null;
  try {
    body = (await res.json()) as Envelope<T>;
  } catch {
    body = null;
  }

  if (!res.ok || !body || body.ok === false) {
    const code = body?.error?.code || `HTTP_${res.status}`;
    const msg =
      body?.error?.message ||
      (res.status === 429 ? '请求过于频繁，请稍后再试' : `服务异常（${res.status}）`);
    throw new ApiError(msg, code, res.status);
  }
  return body.data as T;
}

export function apiTs() {
  return Math.floor(Date.now() / 1000);
}

export async function getHealth() {
  return request<{ uptime: number; version: string }>('health', 5000);
}

export async function getWeather(lat: number, lon: number): Promise<WeatherData> {
  if (MOCK) return (await import('../mock/weather.json')).default as unknown as WeatherData;
  return request<WeatherData>(`weather?lat=${lat.toFixed(4)}&lon=${lon.toFixed(4)}`);
}

/**
 * 长期平均气候（1991–2020 气候态）：每月平均气温 / 月降水量。
 * 上游首次计算约 2–3 秒，后端按 0.25° 网格缓存 30 天。
 */
export async function getClimate(lat: number, lon: number): Promise<ClimateData> {
  const d = await request<ClimateData>(`climate?lat=${lat.toFixed(4)}&lon=${lon.toFixed(4)}`, 30000);
  if (!d || !Array.isArray(d.months) || d.months.length !== 12) {
    throw new ApiError('气候数据格式异常', 'BAD_PAYLOAD');
  }
  return d;
}

export async function getRadar(): Promise<RadarData> {
  if (MOCK) return (await import('../mock/radar.json')).default as unknown as RadarData;
  return request<RadarData>('radar');
}

export async function getSatellite(): Promise<SatelliteData> {
  if (MOCK) return (await import('../mock/satellite.json')).default as unknown as SatelliteData;
  return request<SatelliteData>('satellite');
}

/** 契约 v1.2：/api/precip —— 全球降水强度（GIBS IMERG，约 3 小时延迟） */
export async function getPrecip(): Promise<PrecipData> {
  if (MOCK) return (await import('../mock/precip.json')).default as unknown as PrecipData;
  return request<PrecipData>('precip', 10000);
}

export async function getGeocode(q: string, limit = 6): Promise<GeoResult[]> {
  if (MOCK) {
    const all = (await import('../mock/geocode.json')).default as unknown as GeoResult[];
    const key = q.trim();
    if (!key) return [];
    const hit = all.filter((r) => (r.name + r.displayName).includes(key));
    return hit.length ? hit.slice(0, limit) : all.slice(0, limit);
  }
  return request<GeoResult[]>(`geocode?q=${encodeURIComponent(q)}&limit=${limit}`, 20000);
}

/**
 * 逆地理编码：坐标 → 地名。
 * 后端可能尚未部署（404）；任何失败都返回 null，由 UI 降级为坐标显示，不抛错、不打扰用户。
 */
export async function getReverse(lat: number, lon: number): Promise<ReverseResult | null> {
  if (MOCK) return null;
  try {
    const r = await request<ReverseResult>(
      `reverse?lat=${lat.toFixed(5)}&lon=${lon.toFixed(5)}`,
      8000,
    );
    if (!r || !(r.name || r.displayName)) return null;
    return {
      ...r,
      name: (r.name || r.displayName || '').trim(),
      displayName: (r.displayName || '').trim(),
    };
  } catch {
    // 404（未部署）/ 超时 / 429 → 静默降级
    return null;
  }
}

export async function getBasemaps(): Promise<BasemapDesc[]> {
  if (MOCK) return (await import('../mock/basemaps.json')).default as unknown as BasemapDesc[];
  return request<BasemapDesc[]>('basemaps', 8000);
}

/* ------------------------------------------------------------------ *
 * 契约 v1.1 新增
 * ------------------------------------------------------------------ */

/** GET /api/config —— 启动时读公开配置；失败返回 null（静默降级） */
export async function getConfig(timeoutMs = 4000): Promise<AppConfig | null> {
  try {
    return await request<AppConfig>('config', timeoutMs);
  } catch {
    return null;
  }
}

/** GET /api/ion-token —— 仅 config.ionTokenPresent 为 true 时调用；失败返回空串 */
export async function getIonToken(timeoutMs = 4000): Promise<string> {
  try {
    const d = await request<{ token?: string }>('ion-token', timeoutMs);
    const t = typeof d?.token === 'string' ? d.token.trim() : '';
    return t;
  } catch {
    return '';
  }
}

/**
 * GET /api/borders?level=country —— 原样 GeoJSON（无统一信封）。
 * 失败抛错，由调用方静默降级（省界属可选项，不能影响地球）。
 */
export async function getBorders(
  level: 'country' | 'province' = 'country',
  timeoutMs = 15000,
): Promise<GeoJsonFeatureCollection> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(apiUrl(`borders?level=${level}`), {
      signal: ctl.signal,
      headers: { Accept: 'application/geo+json, application/json' },
      credentials: 'same-origin',
    });
    if (!res.ok) throw new ApiError(`边界数据不可用（${res.status}）`, `HTTP_${res.status}`, res.status);
    const geo = (await res.json()) as GeoJsonFeatureCollection;
    if (!geo || !Array.isArray(geo.features)) {
      throw new ApiError('边界数据格式异常', 'BAD_PAYLOAD', 0);
    }
    return geo;
  } catch (e) {
    if (e instanceof ApiError) throw e;
    if ((e as Error)?.name === 'AbortError') throw new ApiError('边界数据超时', 'TIMEOUT');
    throw new ApiError('边界数据加载失败', 'NETWORK');
  } finally {
    clearTimeout(timer);
  }
}

/* ------------------------------------------------------------------ *
 * 契约 v1.3：图层目录 + 气象场
 * 内存缓存 20 分钟（同一 key 复用，切换开关不重复打后端）
 * ------------------------------------------------------------------ */

const CACHE_TTL = 20 * 60 * 1000;
const cache = new Map<string, { at: number; data: unknown }>();

function withCache<T>(key: string, load: () => Promise<T>, ttl = CACHE_TTL): Promise<T> {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < ttl) return Promise.resolve(hit.data as T);
  return load().then((data) => {
    cache.set(key, { at: Date.now(), data });
    return data;
  });
}

/* ------------------------------------------------------------------ *
 * 契约 v1.4：城市数据包
 * 目录与 GeoJSON 都缓存 5 分钟：重复开关同一图层不再拉 1.3MB
 * ------------------------------------------------------------------ */

const CITY_CACHE_TTL = 5 * 60 * 1000;

/** GET /api/city/:code/layers —— 城市图层目录（统一信封） */
export async function getCityLayers(code = CITY_CODE): Promise<CityLayerItem[]> {
  return withCache(
    `city:${code}:layers`,
    async () => {
      const list = await request<CityLayerItem[]>(`city/${code}/layers`, 12000);
      if (!Array.isArray(list)) throw new ApiError('城市图层目录格式异常', 'BAD_PAYLOAD');
      return list.filter((x) => x && typeof x.id === 'string');
    },
    CITY_CACHE_TTL,
  );
}

/**
 * GET /api/city/:code/:id —— 原始 GeoJSON（**不在统一信封里**）。
 * 5 分钟内存缓存；失败抛 ApiError，由面板弹回开关 + Toast。
 */
export async function getCityLayer(id: string, code = CITY_CODE, timeoutMs = 30000): Promise<CityGeoJson> {
  return withCache(
    `city:${code}:${id}`,
    async () => {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), timeoutMs);
      try {
        const res = await fetch(apiUrl(`city/${code}/${encodeURIComponent(id)}`), {
          signal: ctl.signal,
          headers: { Accept: 'application/geo+json, application/json' },
          credentials: 'same-origin',
        });
        if (!res.ok) {
          throw new ApiError(
            res.status === 404 ? '城市图层暂未上线' : `城市图层不可用（${res.status}）`,
            res.status === 404 ? 'NOT_FOUND' : `HTTP_${res.status}`,
            res.status,
          );
        }
        const geo = (await res.json()) as CityGeoJson;
        if (!geo || !Array.isArray(geo.features)) throw new ApiError('城市图层数据格式异常', 'BAD_PAYLOAD');
        return geo;
      } catch (e) {
        if (e instanceof ApiError) throw e;
        if ((e as Error)?.name === 'AbortError') throw new ApiError('城市图层加载超时', 'TIMEOUT');
        throw new ApiError('城市图层加载失败，请检查网络', 'NETWORK');
      } finally {
        clearTimeout(timer);
      }
    },
    CITY_CACHE_TTL,
  );
}

/** 手动清除缓存（调试用；正常流程不调用） */
export function clearApiCache(prefix?: string) {
  if (!prefix) {
    cache.clear();
    return;
  }
  for (const k of [...cache.keys()]) if (k.startsWith(prefix)) cache.delete(k);
}

/** 默认气象场范围 / 分辨率（契约 G） */
export const FIELD_BBOX: [number, number, number, number] = [73, 15, 136, 55];
export const FIELD_STEP = 3;

const FIELD_MOCK: Record<string, () => Promise<{ default: unknown }>> = {
  temp: () => import('../mock/field-temp.json'),
  pressure: () => import('../mock/field-pressure.json'),
  wind: () => import('../mock/field-wind.json'),
};

function assertField(d: FieldData | null | undefined, v: string): FieldData {
  if (!d || !Array.isArray(d.values) || !Array.isArray(d.bbox) || d.bbox.length !== 4) {
    throw new ApiError(`${v} 气象场数据格式异常`, 'BAD_PAYLOAD');
  }
  if (!Number.isFinite(d.nx) || !Number.isFinite(d.ny) || d.nx <= 0 || d.ny <= 0) {
    throw new ApiError(`${v} 气象场网格尺寸异常`, 'BAD_PAYLOAD');
  }
  return d;
}

/**
 * GET /api/layers —— 图层目录（契约 H）。
 * 后端会剔除不可用模板；前端缓存 20 分钟，面板重开不重复请求。
 */
export async function getLayers(): Promise<LayerCatalogItem[]> {
  return withCache('layers', async () => {
    if (MOCK) return (await import('../mock/layers.json')).default as unknown as LayerCatalogItem[];
    const list = await request<LayerCatalogItem[]>('layers', 12000);
    if (!Array.isArray(list)) throw new ApiError('图层目录格式异常', 'BAD_PAYLOAD');
    return list;
  });
}

/**
 * GET /api/field?var=…&bbox=…&step=… —— 实时气象场（契约 G）。
 * 缓存 key 含 var + bbox + step，20 分钟内同一场只请求一次。
 */
export async function getField(
  v: 'temp' | 'pressure' | 'wind' | 'sst',
  bbox: [number, number, number, number] = FIELD_BBOX,
  step = FIELD_STEP,
): Promise<FieldData> {
  const key = `field:${v}:${bbox.join(',')}:${step}`;
  return withCache(key, async () => {
    if (MOCK) {
      const load = FIELD_MOCK[v];
      if (!load) throw new ApiError(`暂不支持 ${v} 气象场`, 'BAD_REQUEST');
      return assertField((await load()).default as FieldData, v);
    }
    const q = `field?var=${encodeURIComponent(v)}&bbox=${bbox.join(',')}&step=${step}`;
    return assertField(await request<FieldData>(q, 20000), v);
  });
}
