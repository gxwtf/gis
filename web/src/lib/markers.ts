/**
 * 「我的标记」纯函数层（无 React / 无 Cesium 依赖，可在 Node 里直接单测）
 *
 * 存储契约：localStorage['gxgis.markers'] = JSON 数组
 *   { id, name, lat, lon, label, createdAt }
 *
 * 设计要点：
 * - 同坐标 ±1 米视为同一地点：addMarker 不新增，而是覆盖已有条目的 name/label
 *   （保留原 id 与 createdAt，避免列表顺序跳动）。
 * - localStorage 不可用（隐私模式 / 配额满）时静默降级为仅内存：
 *   saveMarkers 返回 persisted=false，调用方继续用返回的数组即可。
 * - 数量上限 MAX_MARKERS = 200，超出由调用方提示，这里只做防御性截断。
 */

export const MARKERS_KEY = 'gxgis.markers';
export const MARKERS_VISIBLE_KEY = 'gxgis.markers.visible';
export const MAX_MARKERS = 200;
/** 去重半径：1 米 */
export const DEDUPE_METERS = 1;

export interface SavedMarker {
  id: string;
  /** 用户可改的显示名 */
  name: string;
  lat: number;
  lon: number;
  /** 逆地理返回的原始主名（或坐标串），用于回填与溯源 */
  label: string;
  /** 毫秒时间戳 */
  createdAt: number;
}

/** 只依赖 Storage 的最小子集，方便测试注入假实现 */
export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/** 浏览器里安全取 localStorage（隐私模式下 getter 自身可能抛错） */
export function safeStorage(): StorageLike | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    const probe = '__gxgis_probe__';
    window.localStorage.setItem(probe, '1');
    window.localStorage.removeItem(probe);
    return window.localStorage;
  } catch {
    return null;
  }
}

/** 经纬度格式化：39.904°, 116.407° */
export function coordText(lat: number, lon: number, digits = 3): string {
  return `${lat.toFixed(digits)}°, ${lon.toFixed(digits)}°`;
}

const EARTH_R = 6371008.8;

/** 球面距离（米），Haversine */
export function distanceMeters(aLat: number, aLon: number, bLat: number, bLon: number): number {
  const toRad = Math.PI / 180;
  const dLat = (bLat - aLat) * toRad;
  const dLon = (bLon - aLon) * toRad;
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(aLat * toRad) * Math.cos(bLat * toRad) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_R * Math.asin(Math.min(1, Math.sqrt(s)));
}

export function isSameSpot(
  a: { lat: number; lon: number },
  b: { lat: number; lon: number },
  tolerance = DEDUPE_METERS,
): boolean {
  if (!isFiniteCoord(a.lat, a.lon) || !isFiniteCoord(b.lat, b.lon)) return false;
  return distanceMeters(a.lat, a.lon, b.lat, b.lon) <= tolerance;
}

function isFiniteCoord(lat: unknown, lon: unknown): boolean {
  return (
    typeof lat === 'number' &&
    typeof lon === 'number' &&
    Number.isFinite(lat) &&
    Number.isFinite(lon) &&
    Math.abs(lat) <= 90 &&
    Math.abs(lon) <= 180
  );
}

function cleanName(raw: unknown, fallback: string): string {
  const s = typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim() : '';
  if (!s) return fallback;
  return s.length > 40 ? `${s.slice(0, 40)}…` : s;
}

/** 把任意来源的数据收敛成合法数组（脏数据 / 旧版本 / 手改 localStorage 都不怕） */
export function sanitizeMarkers(raw: unknown): SavedMarker[] {
  if (!Array.isArray(raw)) return [];
  const out: SavedMarker[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const o = item as Record<string, unknown>;
    const lat = Number(o.lat);
    const lon = Number(o.lon);
    if (!isFiniteCoord(lat, lon)) continue;
    const id = typeof o.id === 'string' && o.id ? o.id : makeId();
    const fallback = coordText(lat, lon);
    const label = cleanName(o.label, fallback);
    const name = cleanName(o.name, label);
    const createdAt = Number.isFinite(Number(o.createdAt)) ? Number(o.createdAt) : Date.now();
    out.push({ id, name, lat, lon, label, createdAt });
    if (out.length >= MAX_MARKERS) break;
  }
  return out;
}

export function loadMarkers(storage: StorageLike | null = safeStorage()): SavedMarker[] {
  if (!storage) return [];
  try {
    const raw = storage.getItem(MARKERS_KEY);
    if (!raw) return [];
    return sanitizeMarkers(JSON.parse(raw));
  } catch {
    return [];
  }
}

/** 返回是否真的写盘成功；失败不影响内存中的数组 */
export function saveMarkers(
  list: SavedMarker[],
  storage: StorageLike | null = safeStorage(),
): boolean {
  if (!storage) return false;
  try {
    storage.setItem(MARKERS_KEY, JSON.stringify(list.slice(0, MAX_MARKERS)));
    return true;
  } catch {
    return false;
  }
}

let seq = 0;

export function makeId(): string {
  seq += 1;
  const rand = Math.random().toString(36).slice(2, 8);
  return `m${Date.now().toString(36)}${seq.toString(36)}${rand}`;
}

export interface AddMarkerInput {
  lat: number;
  lon: number;
  /** 显示名（用户可改）；缺省用 label / 坐标 */
  name?: string;
  /** 逆地理主名或坐标串 */
  label?: string;
  /** 测试可注入，便于断言确定性 */
  id?: string;
  createdAt?: number;
}

export interface AddMarkerResult {
  list: SavedMarker[];
  marker: SavedMarker;
  /** true = 命中 ±1 米去重，覆盖了旧条目（未新增） */
  duplicate: boolean;
  /** true = 已达上限，未写入（list 原样返回） */
  full: boolean;
  persisted: boolean;
}

/**
 * 新增一个标记；同坐标（±1 米）视为同一点 → 覆盖名称，不产生重复条目。
 */
export function addMarker(
  list: SavedMarker[],
  input: AddMarkerInput,
  storage: StorageLike | null = safeStorage(),
): AddMarkerResult {
  const lat = Number(input.lat);
  const lon = Number(input.lon);
  if (!isFiniteCoord(lat, lon)) {
    return { list, marker: null as unknown as SavedMarker, duplicate: false, full: false, persisted: false };
  }

  const fallbackLabel = coordText(lat, lon);
  const label = cleanName(input.label, fallbackLabel);
  const name = cleanName(input.name, label);

  const hit = list.find((m) => isSameSpot(m, { lat, lon }));
  if (hit) {
    const marker: SavedMarker = { ...hit, name, label, lat, lon };
    const next = list.map((m) => (m.id === hit.id ? marker : m));
    return { list: next, marker, duplicate: true, full: false, persisted: saveMarkers(next, storage) };
  }

  if (list.length >= MAX_MARKERS) {
    return { list, marker: null as unknown as SavedMarker, duplicate: false, full: true, persisted: false };
  }

  const marker: SavedMarker = {
    id: input.id && input.id ? input.id : makeId(),
    name,
    lat,
    lon,
    label,
    createdAt: input.createdAt ?? Date.now(),
  };
  const next = [...list, marker];
  return { list: next, marker, duplicate: false, full: false, persisted: saveMarkers(next, storage) };
}

export function removeMarker(
  list: SavedMarker[],
  id: string,
  storage: StorageLike | null = safeStorage(),
): SavedMarker[] {
  const next = list.filter((m) => m.id !== id);
  if (next.length === list.length) return list;
  saveMarkers(next, storage);
  return next;
}

/* ------------------------------------------------------------------ *
 * GeoJSON 导出
 * ------------------------------------------------------------------ */

export interface MarkerFeature {
  type: 'Feature';
  geometry: { type: 'Point'; coordinates: [number, number] };
  properties: {
    id: string;
    name: string;
    label: string;
    createdAt: string;
  };
}

export interface MarkerFeatureCollection {
  type: 'FeatureCollection';
  name: string;
  features: MarkerFeature[];
}

/** GeoJSON 坐标顺序固定为 [经度, 纬度] */
export function toGeoJSON(list: SavedMarker[]): MarkerFeatureCollection {
  return {
    type: 'FeatureCollection',
    name: '广学GIS 我的标记',
    features: list.slice(0, MAX_MARKERS).map((m) => ({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [round6(m.lon), round6(m.lat)] },
      properties: {
        id: m.id,
        name: m.name,
        label: m.label,
        createdAt: new Date(m.createdAt).toISOString(),
      },
    })),
  };
}

function round6(n: number): number {
  return Math.round(n * 1e6) / 1e6;
}

/** 浏览器下载 markers.geojson；无 DOM 环境（单测）直接返回字符串 */
export function downloadGeoJSON(list: SavedMarker[], filename = 'markers.geojson'): string {
  const text = JSON.stringify(toGeoJSON(list), null, 2);
  if (typeof document === 'undefined') return text;
  const blob = new Blob([text], { type: 'application/geo+json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 8000);
  return text;
}
