/**
 * 城市数据包（契约 v1.4 · I）
 * GET /api/city/:code/layers  → [{id,name,group,kind,note,attribution,count,unit,valueField}]
 * GET /api/city/:code/:layer  → 原始 GeoJSON（不在统一信封里）
 *
 * 图层清单不写死：面板按后端目录渲染，后端加/删图层这边自然跟着变。
 * 渲染策略只按 kind + 几何类型决定（见 cesium/city.ts）。
 */

/** 当前接入的城市（一个分组只服务一个城市，标题显示 name） */
export const CITY_CODE = 'beijing';
export const CITY_NAME = '北京';

export type CityLayerItem = {
  id: string;
  name: string;
  group: string;
  /** geojson = 原样几何；choropleth = 按 valueField 分级设色 */
  kind: 'geojson' | 'choropleth' | (string & {});
  note?: string;
  attribution?: string;
  /** 后端预先点好的要素数（徽标用，不必等 GeoJSON 下载完） */
  count?: number;
  unit?: string;
  /** choropleth 取值字段，默认 population */
  valueField?: string;
};

export type LonLat = [number, number];

export interface CityFeature {
  type?: string;
  properties?: Record<string, unknown> | null;
  geometry: { type: string; coordinates: unknown } | null;
}

export interface CityGeoJson {
  type?: string;
  features: CityFeature[];
}

/** 区县人口分级：6 级固定断点（万人）。返回 null 表示缺测，不上色。 */
export const POP_BREAKS = [50, 100, 150, 200, 250] as const;

export interface PopClass {
  /** 序号，0 = 最低 */
  index: number;
  /** 下限（含），缺测为 null */
  min: number | null;
  /** 上限（不含），顶级为 null */
  max: number | null;
  /** 图例文字 */
  label: string;
  /** #rrggbb */
  color: string;
}

/**
 * 与气象场同一套理念：固定物理域 + 顺序色阶（蓝 → 青 → 绿 → 黄 → 橙 → 红），
 * 同一数值在任何时刻颜色不变，图例与地图永远对得上。半透明填充由渲染层统一加。
 */
export const POP_CLASSES: PopClass[] = [
  { index: 0, min: null, max: 50, label: '<50', color: '#2e6fb7' },
  { index: 1, min: 50, max: 100, label: '50–100', color: '#3fa7c9' },
  { index: 2, min: 100, max: 150, label: '100–150', color: '#6fc98e' },
  { index: 3, min: 150, max: 200, label: '150–200', color: '#e8d24a' },
  { index: 4, min: 200, max: 250, label: '200–250', color: '#f0923c' },
  { index: 5, min: 250, max: null, label: '≥250', color: '#d8342c' },
];

/** 填充透明度 / 边框透明度（choropleth 与独立边界层共用） */
export const POP_FILL_ALPHA = 0.55;
export const POP_STROKE_ALPHA = 0.4;

/** 数值 → 分级（缺测 / 非数字 → null，渲染为不上色） */
export function popClass(v: number | null | undefined): PopClass | null {
  if (typeof v !== 'number' || !Number.isFinite(v)) return null;
  for (const c of POP_CLASSES) {
    const aboveMin = c.min === null || v >= c.min;
    const belowMax = c.max === null || v < c.max;
    if (aboveMin && belowMax) return c;
  }
  return POP_CLASSES[POP_CLASSES.length - 1];
}

/** 图例用：分级色块（左 → 右 6 段硬切，不是渐变） */
export function popLegendGradient(): string {
  const n = POP_CLASSES.length;
  const stops = POP_CLASSES.map((c, i) => {
    const a = (i / n) * 100;
    const b = ((i + 1) / n) * 100;
    return `${c.color} ${a}% ${b}%`;
  });
  return `linear-gradient(to right, ${stops.join(', ')})`;
}

/** 图例刻度：落在每一级色块中心（百分比），标签与色块一一对应 */
export function popLegendTicks(): Array<{ pct: number; label: string }> {
  return POP_CLASSES.map((c, i) => ({
    pct: ((i + 0.5) / POP_CLASSES.length) * 100,
    label: c.label,
  }));
}
