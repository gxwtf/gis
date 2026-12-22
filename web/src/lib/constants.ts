import type { BasemapDesc, LayerCatalogItem } from './types';

/** 内置底图（接口 /api/basemaps 不可用时兜底；形状与契约一致） */
export const BUILTIN_BASEMAPS: BasemapDesc[] = [
  {
    id: 'esri-imagery',
    name: '卫星影像',
    type: 'xyz',
    url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
    maxLevel: 19,
    attribution: 'Esri, Maxar, Earthstar Geographics',
  },
  {
    id: 'esri-street',
    name: '街道',
    type: 'xyz',
    url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}',
    maxLevel: 19,
    attribution: 'Esri, HERE, Garmin, OpenStreetMap contributors',
  },
  {
    id: 'osm',
    name: 'OSM',
    type: 'xyz',
    url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
    maxLevel: 19,
    attribution: '© OpenStreetMap contributors',
  },
  {
    id: 'opentopomap',
    name: '等高线地形图',
    type: 'xyz',
    url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Topo_Map/MapServer/tile/{z}/{y}/{x}',
    maxLevel: 19,
    attribution: 'Esri, HERE, Garmin, © OpenStreetMap contributors, and the GIS user community',
  },
];

/**
 * 底图兜底补丁：/api/basemaps 尚未收录的底图，前端合并时本地补上
 * （写法同 FALLBACK_FIELD_LAYERS：后端一旦返回同 id 条目，以后端为准）。
 */
export const FALLBACK_BASEMAPS: BasemapDesc[] = [
  {
    id: 'opentopomap',
    name: '等高线地形图',
    type: 'xyz',
    url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Topo_Map/MapServer/tile/{z}/{y}/{x}',
    maxLevel: 19,
    attribution: 'Esri, HERE, Garmin, © OpenStreetMap contributors, and the GIS user community',
  },
];

/** 合并后端底图清单：缺哪条补哪条，顺序保持不变（补丁追加在末尾） */
export function mergeBasemaps(list: BasemapDesc[]): BasemapDesc[] {
  const out = Array.isArray(list) ? [...list] : [];
  if (!out.length) return [...BUILTIN_BASEMAPS];
  for (const patch of FALLBACK_BASEMAPS) {
    if (!out.some((b) => b?.id === patch.id)) out.push({ ...patch });
  }
  return out;
}

/** 中国全域初始视角 */
export const HOME_VIEW = { lon: 105, lat: 34, height: 6000000 };

/**
 * 契约 v1.3：实时气象场图层（type=field）。
 * /api/layers 目录若还没收录 field 项，前端用这三条兜底挂到「气象」组；
 * 目录里一旦出现同 fieldVar 的项，就以后端为准（不再重复显示）。
 */
export const FALLBACK_FIELD_LAYERS: LayerCatalogItem[] = [
  {
    id: 'field-temp',
    name: '实时气温',
    group: 'weather',
    type: 'field',
    fieldVar: 'temp',
    opacity: 0.9,
    unit: '°C',
    attribution: 'Open-Meteo',
    note: '中国及周边实时网格，约 15 分钟更新',
    legend: 'temp',
  },
  {
    id: 'field-pressure',
    name: '实时气压',
    group: 'weather',
    type: 'field',
    fieldVar: 'pressure',
    opacity: 0.9,
    unit: 'hPa',
    attribution: 'Open-Meteo',
    note: '海平面气压，约 15 分钟更新',
    legend: 'pressure',
  },
  {
    id: 'field-wind',
    name: '实时风场',
    group: 'weather',
    type: 'field',
    fieldVar: 'wind',
    opacity: 0.9,
    unit: 'm/s',
    attribution: 'Open-Meteo',
    note: '箭头 = 风向，长度 ∝ 风速',
    legend: 'wind',
  },
];
