export function fmtCoord(lat: number, lon: number) {
  const ns = lat >= 0 ? 'N' : 'S';
  const ew = lon >= 0 ? 'E' : 'W';
  return `${Math.abs(lat).toFixed(4)}°${ns} ${Math.abs(lon).toFixed(4)}°${ew}`;
}

export function fmtHeight(m: number) {
  if (!isFinite(m)) return '—';
  if (m >= 100000) return `${Math.round(m / 1000)} km`;
  if (m >= 10000) return `${(m / 1000).toFixed(1)} km`;
  if (m >= 1000) return `${(m / 1000).toFixed(1)} km`;
  return `${Math.round(m)} m`;
}

function pad(n: number) {
  return n < 10 ? `0${n}` : `${n}`;
}

/** unix 秒 → HH:mm */
export function fmtClock(ts?: number | null) {
  if (!ts) return '—';
  const d = new Date(ts * 1000);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/**
 * 雷达帧时间：与首帧同一天只显示 HH:mm；跨天补「M/D」。
 * 拖动/播放跨越 实况 → 预报（甚至跨零点）时时间才不会产生歧义。
 */
export function fmtRadarTime(ts?: number | null, baseTs?: number | null) {
  if (!ts) return '—';
  const d = new Date(ts * 1000);
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  if (!baseTs) return hm;
  const b = new Date(baseTs * 1000);
  const sameDay =
    d.getFullYear() === b.getFullYear() && d.getMonth() === b.getMonth() && d.getDate() === b.getDate();
  return sameDay ? hm : `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
}

/** 帧类型 → 中文标签（past 实况 / nowcast·forecast 预报） */
export function radarFrameLabel(type?: string) {
  return type && type !== 'past' ? '预报' : '实况';
}

/** ISO 本地时间串 "2026-11-12T14:00" → HH:mm */
export function fmtHourLabel(iso: string) {
  const m = /T(\d{2}):(\d{2})/.exec(iso);
  return m ? `${m[1]}:${m[2]}` : iso;
}

export function fmtDateLabel(iso: string, index: number) {
  if (index === 0) return '今天';
  if (index === 1) return '明天';
  const d = new Date(`${iso}T00:00:00`);
  if (isNaN(d.getTime())) return iso;
  const week = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][d.getDay()];
  return `${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${week}`;
}

export function fmtNumber(v: number | null | undefined, digits = 0, unit = '') {
  if (v === null || v === undefined || Number.isNaN(v)) return '—';
  return `${v.toFixed(digits)}${unit}`;
}

/** 风向角度 → 箭头旋转角 */
export function windArrow(deg: number) {
  return deg + 180; // 气象风向为「来向」，箭头指去去
}

/** 气象场数据时刻 "2026-11-12T11:00" → "11-12 11:00"（图例/面板一行放得下） */
export function fmtFieldTime(iso?: string | null) {
  if (!iso) return '';
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})/.exec(iso);
  return m ? `${m[2]}-${m[3]} ${m[4]}:${m[5]}` : iso;
}
