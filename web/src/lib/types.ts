/** API 契约类型（见 docs/API-CONTRACT.md，前端不重复映射业务字段） */

export interface Envelope<T> {
  ok: boolean;
  data?: T;
  ts?: number;
  cached?: boolean;
  stale?: boolean;
  error?: { code: string; message: string };
}

export type WeatherIcon =
  | 'clear'
  | 'mostly-clear'
  | 'partly-cloudy'
  | 'overcast'
  | 'fog'
  | 'drizzle'
  | 'rain'
  | 'heavy-rain'
  | 'snow'
  | 'thunder'
  | 'unknown';

export interface WeatherCurrent {
  time: string;
  temperature: number;
  apparent: number;
  humidity: number;
  precipitation: number;
  weatherCode: number;
  weatherText: string;
  weatherIcon: WeatherIcon;
  cloudCover: number;
  pressure: number;
  windSpeed: number;
  windDirection: number;
  windDirectionText: string;
  windGust: number;
  visibility: number;
  isDay: boolean;
  uvIndex: number;
}

export interface WeatherHourly {
  time: string[];
  temperature: number[];
  precipitationProbability: number[];
  precipitation: number[];
  weatherCode: number[];
  windSpeed: number[];
  windDirection: number[];
  humidity: number[];
  cloudCover: number[];
  visibility: number[];
}

export interface WeatherDaily {
  date: string;
  weatherCode: number;
  weatherText: string;
  weatherIcon: WeatherIcon;
  tempMax: number;
  tempMin: number;
  precipitationSum: number;
  precipitationProbability: number;
  windSpeedMax: number;
  sunrise: string;
  sunset: string;
}

export interface WeatherAir {
  time: string;
  aqi: number;
  aqiLevel: string;
  pm25: number;
  pm10: number;
  ozone: number;
  no2: number;
  so2: number;
  co: number;
}

export interface WeatherData {
  location: { lat: number; lon: number; timezone: string; elevation: number };
  current: WeatherCurrent;
  hourly: WeatherHourly;
  daily: WeatherDaily[];
  air: WeatherAir | null;
  attribution?: string;
}

/** 契约 v1.1 A：past=实况，nowcast=短时预报（RainViewer），forecast=更远期（保留） */
export type RadarFrameType = 'past' | 'nowcast' | 'forecast';

export interface RadarFrame {
  time: number;
  path: string;
  /** 后端可能给出未列入契约的新类型，用 string 兜底避免解析期崩溃 */
  type: RadarFrameType | (string & {});
}

export interface RadarData {
  host: string;
  generated?: number;
  frames: RadarFrame[];
  attribution?: string;
}

export interface SatelliteData {
  date: string;
  template: string;
  maxLevel?: number;
  attribution?: string;
}

/** 契约 v1.2：NASA GIBS / GPM IMERG 全球降水强度（约 3 小时延迟） */
export interface PrecipData {
  template: string;
  maxLevel: number;
  attribution?: string;
  note?: string;
}

export interface GeoResult {
  name: string;
  displayName: string;
  lat: number;
  lon: number;
  type: string;
  countryCode?: string | null;
  originalName?: string;
  originalDisplayName?: string;
  translated?: boolean;
}

/** /api/reverse 逆地理结果（契约：data 里带 name / displayName / 行政层级） */
export interface ReverseResult {
  name: string;
  displayName: string;
  city?: string | null;
  district?: string | null;
  state?: string | null;
  country?: string | null;
  countryCode?: string | null;
  originalName?: string;
  originalDisplayName?: string;
  translated?: boolean;
  language?: string | null;
  lat: number;
  lon: number;
  source?: string;
}

/** /api/climate 长期平均气候（1991–2020 气候态） */
export interface ClimateMonth {
  month: number;
  temperature: number | null;
  precipitation: number | null;
}

export interface ClimateData {
  location: {
    lat: number;
    lon: number;
    gridLat?: number | null;
    gridLon?: number | null;
    timezone?: string | null;
    elevation?: number | null;
  };
  period: { startYear: number; endYear: number; years: number };
  model?: string;
  months: ClimateMonth[];
  annual: { temperature: number | null; precipitation: number | null };
  attribution?: string;
}

/** 契约 v1.1 C：前端启动读取的公开配置（绝不含 token 本身） */
export interface AppConfig {
  ionTokenPresent: boolean;
  terrainEnabled: boolean;
  buildingsEnabled: boolean;
  version?: string;
}

/** 契约 v1.1 B：/api/borders 原样返回 GeoJSON（无统一信封） */
export interface GeoJsonFeature {
  properties?: { name?: string } | null;
  geometry: { type: string; coordinates: unknown } | null;
}

export interface GeoJsonFeatureCollection {
  type?: string;
  features: GeoJsonFeature[];
}

export interface BasemapDesc {
  id: string;
  name: string;
  type: string;
  url: string;
  maxLevel?: number;
  attribution?: string;
}

/* ------------------------------------------------------------------ *
 * 契约 v1.3（H 图层目录 / G 气象场网格）
 * ------------------------------------------------------------------ */

export type FieldVar = 'temp' | 'pressure' | 'wind' | 'sst';

export type LayerGroup = 'weather' | 'ocean';

/** `gibs`=瓦片模板；`field`=实时网格；后端未来可能加新类型，用 string 兜底 */
export type LayerType = 'gibs' | 'field';

export interface LayerCatalogItem {
  id: string;
  name: string;
  group: LayerGroup | (string & {});
  type: LayerType | (string & {});
  /** type==='gibs'：含 {z}/{y}/{x} 的 WMTS 模板 */
  template?: string;
  /** type==='field'：temp | pressure | wind | sst */
  fieldVar?: FieldVar | (string & {});
  /** type==='field'：该图层的取样范围与分辨率（缺省用 FIELD_BBOX/FIELD_STEP） */
  bbox?: [number, number, number, number];
  step?: number;
  maxLevel?: number;
  opacity?: number;
  unit?: string;
  attribution?: string;
  note?: string;
  /** 色阶 id（scales.ts），未定义则只显示来源 */
  legend?: string;
}

/** 契约 G：/api/field —— 行 0 = 最南，列 0 = 最西；缺测为 null */
export interface FieldData {
  var: FieldVar | (string & {});
  unit: string;
  label: string;
  bbox: [number, number, number, number];
  step: number;
  nx: number;
  ny: number;
  time: string;
  source?: string;
  values: Array<Array<number | null>>;
  u?: Array<Array<number | null>>;
  v?: Array<Array<number | null>>;
  min: number;
  max: number;
  note?: string;
}
