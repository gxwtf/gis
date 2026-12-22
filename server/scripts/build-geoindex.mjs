#!/usr/bin/env node
// 从阿里 DataV 拉全国省市数据，生成 src/data/cn-admin.json
// 可重复执行：输出按 adcode 排序、字段固定，结果稳定。
// 用法：node scripts/build-geoindex.mjs [--out path]

import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');
const BASE = 'https://geo.datav.aliyun.com/areas_v3/bound';
const UA = 'Mozilla/5.0 (compatible; gx-gis/1.0)';
const CONCURRENCY = 4;
const TIMEOUT_MS = 20000;

const argOut = process.argv.indexOf('--out');
const OUT = argOut > -1 ? resolve(process.argv[argOut + 1]) : resolve(ROOT, 'src/data/cn-admin.json');

async function getJson(url, attempt = 1) {
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': UA, Accept: 'application/json' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } catch (err) {
    if (attempt < 3) {
      await new Promise((r) => setTimeout(r, 600 * attempt));
      return getJson(url, attempt + 1);
    }
    throw err;
  }
}

// 取中心点：优先 properties.center，其次 centroid，最后几何包围盒中心
function centerOf(feature) {
  const p = feature?.properties || {};
  for (const c of [p.center, p.centroid]) {
    if (Array.isArray(c) && c.length >= 2 && Number.isFinite(Number(c[0])) && Number.isFinite(Number(c[1]))) {
      return [Number(c[0]), Number(c[1])];
    }
  }
  let minLon = Infinity; let minLat = Infinity; let maxLon = -Infinity; let maxLat = -Infinity;
  const walk = (node) => {
    if (!Array.isArray(node)) return;
    if (typeof node[0] === 'number' && typeof node[1] === 'number') {
      if (node[0] < minLon) minLon = node[0];
      if (node[0] > maxLon) maxLon = node[0];
      if (node[1] < minLat) minLat = node[1];
      if (node[1] > maxLat) maxLat = node[1];
      return;
    }
    for (const child of node) walk(child);
  };
  walk(feature?.geometry?.coordinates);
  if (!Number.isFinite(minLon)) return null;
  return [(minLon + maxLon) / 2, (minLat + maxLat) / 2];
}

const round = (n) => Math.round(n * 1e4) / 1e4;

async function runPool(tasks, limit) {
  const results = new Array(tasks.length);
  let cursor = 0;
  async function worker() {
    while (cursor < tasks.length) {
      const i = cursor;
      cursor += 1;
      results[i] = await tasks[i]();
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, worker));
  return results;
}

async function main() {
  console.log('[1/3] 拉取全国省级边界…');
  const country = await getJson(`${BASE}/100000_full.json`);
  const provinces = (country.features || []).filter((f) => f?.properties?.adcode);
  console.log(`      省级要素 ${provinces.length} 个`);

  const entries = [];

  for (const f of provinces) {
    const p = f.properties;
    const c = centerOf(f);
    const name = p.name;
    const adcode = Number(p.adcode);
    if (!name || !c) continue;
    entries.push({
      name,
      fullName: name,
      lat: round(c[1]),
      lon: round(c[0]),
      level: 'province',
      adcode,
      province: name,
      city: null,
    });
  }

  console.log('[2/3] 拉取各省下辖市/区…');
  const tasks = provinces.map((f) => async () => {
    const p = f.properties;
    const adcode = Number(p.adcode);
    const provinceName = p.name;
    const url = `${BASE}/${adcode}_full.json`;
    try {
      const data = await getJson(url);
      return { provinceName, adcode, features: data.features || [] };
    } catch (err) {
      console.warn(`      ! ${provinceName}(${adcode}) 拉取失败：${err.message}`);
      return { provinceName, adcode, features: [] };
    }
  });
  const children = await runPool(tasks, CONCURRENCY);

  for (const { provinceName, features } of children) {
    for (const f of features) {
      const p = f?.properties;
      if (!p?.name || !p?.adcode) continue;
      const c = centerOf(f);
      if (!c) continue;
      const level = p.level === 'district' ? 'district' : (p.level === 'city' ? 'city' : 'city');
      entries.push({
        name: p.name,
        fullName: `${provinceName} ${p.name}`,
        lat: round(c[1]),
        lon: round(c[0]),
        level,
        adcode: Number(p.adcode),
        province: provinceName,
        city: level === 'district' ? provinceName : p.name,
      });
    }
  }

  // 去重（同 adcode+name 只保留首条）+ 稳定排序
  const seen = new Set();
  const unique = [];
  for (const e of entries) {
    const k = `${e.adcode}:${e.name}`;
    if (seen.has(k)) continue;
    seen.add(k);
    unique.push(e);
  }
  unique.sort((a, b) => a.adcode - b.adcode || a.name.localeCompare(b.name, 'zh-CN'));

  console.log('[3/3] 写出索引…');
  mkdirSync(dirname(OUT), { recursive: true });
  writeFileSync(OUT, `${JSON.stringify(unique, null, 1)}\n`, 'utf8');
  const stat = { total: unique.length, province: 0, city: 0, district: 0 };
  for (const e of unique) stat[e.level] += 1;
  console.log(`      写入 ${OUT}`);
  console.log(`      共 ${stat.total} 条：省 ${stat.province} / 市 ${stat.city} / 区县 ${stat.district}`);
}

main().catch((err) => {
  console.error('构建失败：', err);
  process.exit(1);
});
