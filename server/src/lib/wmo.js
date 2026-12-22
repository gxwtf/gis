// WMO weather code → 中文 + 图标枚举（前端只认 icon 枚举）
const TABLE = {
  0: ['晴', 'clear'],
  1: ['晴间多云', 'mostly-clear'],
  2: ['多云', 'partly-cloudy'],
  3: ['阴', 'overcast'],
  45: ['雾', 'fog'],
  48: ['雾凇', 'fog'],
  51: ['毛毛雨', 'drizzle'],
  53: ['毛毛雨', 'drizzle'],
  55: ['强毛毛雨', 'drizzle'],
  56: ['冻毛毛雨', 'drizzle'],
  57: ['强冻毛毛雨', 'drizzle'],
  61: ['小雨', 'rain'],
  63: ['中雨', 'rain'],
  65: ['大雨', 'heavy-rain'],
  66: ['冻雨', 'rain'],
  67: ['强冻雨', 'heavy-rain'],
  71: ['小雪', 'snow'],
  73: ['中雪', 'snow'],
  75: ['大雪', 'snow'],
  77: ['米雪', 'snow'],
  80: ['阵雨', 'rain'],
  81: ['强阵雨', 'rain'],
  82: ['暴雨', 'heavy-rain'],
  85: ['阵雪', 'snow'],
  86: ['强阵雪', 'snow'],
  95: ['雷阵雨', 'thunder'],
  96: ['雷阵雨伴冰雹', 'thunder'],
  99: ['强雷阵雨伴冰雹', 'thunder'],
};

export function wmoText(code) {
  return TABLE[code]?.[0] ?? '未知';
}

export function wmoIcon(code) {
  return TABLE[code]?.[1] ?? 'unknown';
}

// 风向角 → 中文（16 方位）
const DIRS = ['北风', '东北偏北风', '东北风', '东北偏东风', '东风', '东南偏东风', '东南风', '东南偏南风',
  '南风', '西南偏南风', '西南风', '西南偏西风', '西风', '西北偏西风', '西北风', '西北偏北风'];

export function windDirectionText(deg) {
  if (deg === null || deg === undefined || Number.isNaN(Number(deg))) return '无持续风向';
  const idx = Math.round(((Number(deg) % 360) + 360) % 360 / 22.5) % 16;
  return DIRS[idx];
}

// 空气质量等级：上游取 US AQI（量纲接近国标 AQI），按国标六级分段
export function aqiLevel(aqi) {
  if (aqi === null || aqi === undefined) return null;
  if (aqi <= 50) return '优';
  if (aqi <= 100) return '良';
  if (aqi <= 150) return '轻度污染';
  if (aqi <= 200) return '中度污染';
  if (aqi <= 300) return '重度污染';
  return '严重污染';
}
