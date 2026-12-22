// 本地地理索引：内存加载 src/data/cn-admin.json，名称归一 + 精确/前缀匹配。
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const DATA_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../data/cn-admin.json');

// 后缀按长度从长到短剥离，避免「自治区」被「区」先切掉
const SUFFIXES = [
  '维吾尔自治区', '壮族自治区', '回族自治区', '特别行政区', '自治区',
  '自治州', '自治县', '自治旗', '地区', '盟', '省', '市', '区', '县', '旗', '镇', '乡', '街道',
];

export function normalizeName(raw) {
  let s = String(raw ?? '').trim();
  if (!s) return '';
  s = s.replace(/[\s　]+/g, '');
  s = s.replace(/^中国/, '');
  let changed = true;
  while (changed) {
    changed = false;
    for (const suf of SUFFIXES) {
      if (s.length > suf.length && s.endsWith(suf)) {
        s = s.slice(0, -suf.length);
        changed = true;
        break;
      }
    }
  }
  return s;
}

let index = null;
let byNorm = new Map();

function load() {
  if (index) return index;
  try {
    const raw = readFileSync(DATA_PATH, 'utf8');
    index = JSON.parse(raw);
  } catch (err) {
    console.error(JSON.stringify({ level: 'error', msg: 'geoindex load failed', err: String(err) }));
    index = [];
  }
  byNorm = new Map();
  for (const item of index) {
    for (const key of [item.name, item.fullName]) {
      const n = normalizeName(key);
      if (!n) continue;
      if (!byNorm.has(n)) byNorm.set(n, []);
      const bucket = byNorm.get(n);
      if (!bucket.includes(item)) bucket.push(item);
    }
  }
  return index;
}

const LEVEL_RANK = { province: 0, city: 1, district: 2 };

function toResult(item) {
  const parts = [];
  const seen = new Set();
  for (const p of [item.province, item.city, item.name]) {
    if (!p) continue;
    const n = normalizeName(p);
    if (!n || seen.has(n)) continue;
    seen.add(n);
    parts.push(p);
  }
  return {
    name: item.name,
    displayName: `${parts.join(' ')}, 中国`,
    lat: item.lat,
    lon: item.lon,
    type: item.level === 'district' ? 'district' : 'city',
  };
}

// 查询里带明确行政后缀时，优先返回同层级结果（如「朝阳区」优先区而非朝阳市）
function levelHint(raw) {
  const s = String(raw ?? '').trim();
  if (/[区县旗]$/.test(s)) return 'district';
  if (/市$/.test(s)) return 'city';
  if (/省$/.test(s)) return 'province';
  return null;
}

// 返回 { results, matched: 'exact'|'prefix'|null }
export function searchLocal(q, limit = 6) {
  load();
  const n = normalizeName(q);
  if (!n) return { results: [], matched: null };

  const hint = levelHint(q);
  const exact = byNorm.get(n) || [];
  const rank = (a, b) =>
    ((b.level === hint) - (a.level === hint)) ||
    (LEVEL_RANK[a.level] ?? 9) - (LEVEL_RANK[b.level] ?? 9) ||
    String(a.adcode).localeCompare(String(b.adcode));

  if (exact.length) {
    return { results: exact.sort(rank).slice(0, limit).map(toResult), matched: 'exact' };
  }

  // 前缀匹配：优先靠前的候选，先按层级再按名称长度
  const prefix = index.filter((item) => normalizeName(item.name).startsWith(n));
  if (prefix.length) {
    prefix.sort(
      (a, b) =>
        ((b.level === hint) - (a.level === hint)) ||
        normalizeName(a.name).length - normalizeName(b.name).length ||
        (LEVEL_RANK[a.level] ?? 9) - (LEVEL_RANK[b.level] ?? 9) ||
        String(a.adcode).localeCompare(String(b.adcode)),
    );
    return { results: prefix.slice(0, limit).map(toResult), matched: 'prefix' };
  }
  return { results: [], matched: null };
}

export function geoIndexSize() {
  load();
  return index.length;
}

/**
 * 找最近的政区中心点（球面近似，够用即可）。
 * 用于逆地理编码的兜底：Photon 挂了也能给出「XX附近」。
 */
export function nearestLocal(lon, lat) {
  const list = load() || [];
  let best = null;
  let bestD = Infinity;
  const cosLat = Math.cos((lat * Math.PI) / 180);
  for (const rec of list) {
    if (typeof rec?.lat !== 'number' || typeof rec?.lon !== 'number') continue;
    const dy = (rec.lat - lat) * 111;
    const dx = (rec.lon - lon) * 111 * cosLat;
    const d = Math.hypot(dx, dy);
    if (d < bestD) {
      bestD = d;
      best = rec;
    }
  }
  if (!best) return null;
  return { name: best.name, level: best.level, distanceKm: bestD };
}
