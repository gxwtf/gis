/**
 * 色阶定义（契约 v1.3 I-5）。
 * 同一份定义同时用于：canvas 贴图着色（scaleColor）与右下角图例（scaleCssGradient / scaleTicks）。
 *
 * 取值域用「物理量固定域」而不是每帧数据的 min/max：
 *   同一图层在不同时刻颜色含义一致，图例和贴图永远对得上；
 *   超出域的值在两端夹住，缺测（null）一律透明，不参与着色。
 */

export type RGB = [number, number, number];

export interface ScaleStop {
  /** 该色标对应的物理值 */
  v: number;
  /** #rrggbb */
  color: string;
}

export interface ColorScale {
  id: string;
  label: string;
  unit: string;
  domain: [number, number];
  stops: ScaleStop[];
  /** 图例刻度（物理值，均匀落在 domain 内，渲染时按位置定位） */
  ticks: number[];
  format: (v: number) => string;
}

const int = (v: number) => String(Math.round(v));
const one = (v: number) => (Math.round(v * 10) / 10).toFixed(1);
const signed = (v: number) => `${v > 0 ? '+' : ''}${Math.round(v * 10) / 10}`;

/** 5 组色阶（契约要求：temp / pressure / wind / sst / current） */
export const SCALES: Record<string, ColorScale> = {
  /** 气温：蓝 → 青绿 → 黄 → 红 */
  temp: {
    id: 'temp',
    label: '气温',
    unit: '°C',
    domain: [-30, 40],
    stops: [
      { v: -30, color: '#2c1e6e' },
      { v: -22, color: '#1e4fd0' },
      { v: -14, color: '#2e9fe6' },
      { v: -6, color: '#5fd0cf' },
      { v: 0, color: '#8fdc9a' },
      { v: 8, color: '#b6e05a' },
      { v: 16, color: '#ffd24a' },
      { v: 24, color: '#ff9a3c' },
      { v: 32, color: '#ef5a34' },
      { v: 40, color: '#c11f2c' },
    ],
    ticks: [-30, -12.5, 5, 22.5, 40],
    format: (v) => `${int(v)}°`,
  },

  /** 气压：紫 → 蓝 → 绿 */
  pressure: {
    id: 'pressure',
    label: '气压',
    unit: 'hPa',
    domain: [980, 1040],
    stops: [
      { v: 980, color: '#7b2fbe' },
      { v: 992, color: '#4a55c9' },
      { v: 1002, color: '#2f7fbf' },
      { v: 1012, color: '#35b3a2' },
      { v: 1024, color: '#57c76b' },
      { v: 1040, color: '#a8e06a' },
    ],
    ticks: [980, 995, 1010, 1025, 1040],
    format: int,
  },

  /** 风速：青 → 绿 → 黄 → 红 */
  wind: {
    id: 'wind',
    label: '风速',
    unit: 'm/s',
    domain: [0, 25],
    stops: [
      { v: 0, color: '#22d3ee' },
      { v: 6, color: '#34d399' },
      { v: 12, color: '#a3e635' },
      { v: 18, color: '#fbbf24' },
      { v: 22, color: '#f97316' },
      { v: 25, color: '#ef4444' },
    ],
    ticks: [0, 6, 12, 18, 25],
    format: int,
  },

  /** 海表温度：深蓝 → 青 → 绿 → 黄 → 红 */
  sst: {
    id: 'sst',
    label: '海表温度',
    unit: '°C',
    domain: [-2, 32],
    stops: [
      { v: -2, color: '#1b1f8a' },
      { v: 4, color: '#1d6fe0' },
      { v: 10, color: '#27b6d8' },
      { v: 16, color: '#4fd48a' },
      { v: 22, color: '#c9e04a' },
      { v: 27, color: '#f4a72c' },
      { v: 32, color: '#c62828' },
    ],
    ticks: [-2, 6.5, 15, 23.5, 32],
    format: (v) => `${int(v)}°`,
  },

  /** 洋流分量（东西向 / 南北向）：蓝 → 白 → 红，0 为白 */
  current: {
    id: 'current',
    label: '洋流分量',
    unit: 'm/s',
    domain: [-1.5, 1.5],
    stops: [
      { v: -1.5, color: '#1d4ed8' },
      { v: -0.6, color: '#7fb2ff' },
      { v: 0, color: '#f2f6fb' },
      { v: 0.6, color: '#ff9a8a' },
      { v: 1.5, color: '#c81e1e' },
    ],
    ticks: [-1.5, -0.75, 0, 0.75, 1.5],
    format: signed,
  },
};

/** 后端 legend id / field var 的别名 → 本模块 id */
const ALIAS: Record<string, string> = {
  'air-temperature': 'temp',
  'air-temp': 'temp',
  temperature: 'temp',
  'wind-speed': 'wind',
  'ocean-current': 'current',
  'sea-temp': 'sst',
  'sea-surface-temperature': 'sst',
};

export function getScale(id?: string | null): ColorScale | null {
  if (!id) return null;
  const key = ALIAS[id] || id;
  return SCALES[key] ?? null;
}

export function hexToRgb(hex: string): RGB {
  const h = hex.replace('#', '');
  const s = h.length === 3 ? h.split('').map((c) => c + c).join('') : h;
  const n = parseInt(s, 16);
  if (!Number.isFinite(n)) return [0, 0, 0];
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/** 值 → 0..1（超出 domain 夹住） */
export function normalize(scale: ColorScale, v: number): number {
  const [a, b] = scale.domain;
  if (!Number.isFinite(v) || b === a) return 0;
  const t = (v - a) / (b - a);
  return t < 0 ? 0 : t > 1 ? 1 : t;
}

/** 值 → RGB（分段线性插值） */
export function scaleColor(scale: ColorScale, v: number): RGB {
  const t = normalize(scale, v);
  const stops = scale.stops;
  if (!stops.length) return [0, 0, 0];
  const [a, b] = scale.domain;
  const value = a + t * (b - a);
  if (value <= stops[0].v) return hexToRgb(stops[0].color);
  for (let i = 1; i < stops.length; i++) {
    const prev = stops[i - 1];
    const next = stops[i];
    if (value <= next.v) {
      const span = next.v - prev.v || 1;
      const k = (value - prev.v) / span;
      const c1 = hexToRgb(prev.color);
      const c2 = hexToRgb(next.color);
      return [
        Math.round(c1[0] + (c2[0] - c1[0]) * k),
        Math.round(c1[1] + (c2[1] - c1[1]) * k),
        Math.round(c1[2] + (c2[2] - c1[2]) * k),
      ];
    }
  }
  return hexToRgb(stops[stops.length - 1].color);
}

/** 图例色条（CSS 渐变），色标按 domain 换算百分比 */
export function scaleCssGradient(scale: ColorScale): string {
  const [a, b] = scale.domain;
  const span = b - a || 1;
  const parts = scale.stops.map((s) => {
    const pct = Math.max(0, Math.min(100, ((s.v - a) / span) * 100));
    return `${s.color} ${pct.toFixed(1)}%`;
  });
  return `linear-gradient(90deg, ${parts.join(', ')})`;
}

/** 图例刻度：物理值 → 百分比位置 */
export function scaleTicks(scale: ColorScale): Array<{ pct: number; label: string }> {
  const [a, b] = scale.domain;
  const span = b - a || 1;
  return scale.ticks.map((v) => ({
    pct: Math.max(0, Math.min(100, ((v - a) / span) * 100)),
    label: scale.format(v),
  }));
}
