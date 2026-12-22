#!/usr/bin/env node
/**
 * 「我的标记」纯函数单测（零依赖，跑在服务器 node 上）
 *   node scripts/test-markers.mjs
 *
 * 先把 src/lib/markers.ts 用 esbuild 编成临时 ESM（没有 esbuild 时退回 tsc），
 * 再用 node:assert 断言增/删/去重/上限/GeoJSON/存储降级。
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const src = path.join(root, 'src/lib/markers.ts');
const outDir = mkdtempSync(path.join(tmpdir(), 'gxgis-markers-'));
const outFile = path.join(outDir, 'markers.mjs');

const esbuild = path.join(root, 'node_modules/.bin/esbuild');
const tsc = path.join(root, 'node_modules/.bin/tsc');
if (existsSync(esbuild)) {
  execFileSync(esbuild, [src, '--format=esm', '--platform=neutral', `--outfile=${outFile}`], {
    stdio: 'inherit',
  });
} else if (existsSync(tsc)) {
  execFileSync(
    tsc,
    [
      src,
      '--outDir',
      outDir,
      '--target',
      'es2020',
      '--module',
      'es2020',
      '--moduleResolution',
      'bundler',
      '--skipLibCheck',
    ],
    { stdio: 'inherit' },
  );
} else {
  console.error('找不到 esbuild/tsc，请先在 web/ 下 pnpm install');
  process.exit(1);
}

const emitted = ['markers.mjs', 'markers.js', 'lib/markers.js']
  .map((f) => path.join(outDir, f))
  .find((f) => existsSync(f));
if (!emitted) {
  console.error('编译产物缺失，检查 esbuild/tsc 输出目录');
  process.exit(1);
}
const m = await import(pathToFileURL(emitted).href);
const {
  addMarker,
  removeMarker,
  toGeoJSON,
  loadMarkers,
  saveMarkers,
  sanitizeMarkers,
  distanceMeters,
  isSameSpot,
  coordText,
  MARKERS_KEY,
  MAX_MARKERS,
} = m;

/* ---------------- 测试工具 ---------------- */
let pass = 0;
const failures = [];

function test(name, fn) {
  try {
    fn();
    pass += 1;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    failures.push({ name, e });
    console.log(`  ✗ ${name}\n      ${e.message.split('\n')[0]}`);
  }
}

/** 内存版 localStorage */
function memStorage(init = {}) {
  const map = new Map(Object.entries(init));
  return {
    map,
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => {
      map.set(k, String(v));
    },
  };
}

const bangkokish = { lat: 39.9042, lon: 116.4074 };

console.log('\n[markers] 距离与去重判定');
test('haversine: 1e-5 度纬度 ≈ 1.1 米', () => {
  const d = distanceMeters(39.9042, 116.4074, 39.90421, 116.4074);
  assert.ok(d > 1.0 && d < 1.3, `实测 ${d.toFixed(3)} m`);
});
test('±1 米内视为同一点', () => {
  assert.equal(isSameSpot(bangkokish, { lat: 39.904205, lon: 116.4074 }), true); // ~0.56m
  assert.equal(isSameSpot(bangkokish, { lat: 39.9042, lon: 116.40741 }), true); // ~0.85m
  assert.equal(isSameSpot(bangkokish, { lat: 39.904208, lon: 116.4074 }), true); // ~0.89m 边界内
});
test('超过 1 米不是同一点', () => {
  assert.equal(isSameSpot(bangkokish, { lat: 39.90422, lon: 116.4074 }), false); // ~2.2m
  assert.equal(isSameSpot(bangkokish, { lat: 39.9043, lon: 116.4074 }), false); // ~11m
});

console.log('\n[markers] 新增 / 去重 / 删除');
test('新增写入数组与 localStorage', () => {
  const st = memStorage();
  const r = addMarker([], { ...bangkokish, name: '台基厂头条14号院', label: '台基厂头条14号院' }, st);
  assert.equal(r.list.length, 1);
  assert.equal(r.duplicate, false);
  assert.equal(r.persisted, true);
  assert.equal(r.marker.name, '台基厂头条14号院');
  assert.equal(typeof r.marker.id, 'string');
  assert.ok(r.marker.id.length > 3);
  assert.equal(typeof r.marker.createdAt, 'number');
  const stored = JSON.parse(st.getItem(MARKERS_KEY));
  assert.equal(stored.length, 1);
  assert.equal(stored[0].name, '台基厂头条14号院');
  assert.deepEqual(Object.keys(stored[0]).sort(), ['createdAt', 'id', 'label', 'lat', 'lon', 'name']);
});
test('同坐标 ±1 米 → 覆盖名称，不新增（id 不变）', () => {
  const st = memStorage();
  const a = addMarker([], { ...bangkokish, name: '老名字' }, st);
  const b = addMarker(a.list, { lat: 39.904205, lon: 116.4074, name: '新名字' }, st);
  assert.equal(b.list.length, 1);
  assert.equal(b.duplicate, true);
  assert.equal(b.marker.id, a.marker.id);
  assert.equal(b.list[0].name, '新名字');
  assert.equal(JSON.parse(st.getItem(MARKERS_KEY))[0].name, '新名字');
});
test('相隔 2 米 → 两个独立标记', () => {
  const st = memStorage();
  const a = addMarker([], { ...bangkokish, name: 'A' }, st);
  const b = addMarker(a.list, { lat: 39.90422, lon: 116.4074, name: 'B' }, st);
  assert.equal(b.list.length, 2);
  assert.equal(b.duplicate, false);
  assert.notEqual(b.marker.id, a.marker.id);
});
test('非法坐标不写入', () => {
  const st = memStorage();
  const r = addMarker([], { lat: 999, lon: 1, name: 'x' }, st);
  assert.equal(r.list.length, 0);
  assert.equal(r.marker, null);
});
test('删除：按 id 移除并同步 localStorage', () => {
  const st = memStorage();
  const a = addMarker([], { ...bangkokish, name: 'A' }, st);
  const b = addMarker(a.list, { lat: 40.1, lon: 116.9, name: 'B' }, st);
  const next = removeMarker(b.list, a.marker.id, st);
  assert.equal(next.length, 1);
  assert.equal(next[0].name, 'B');
  assert.equal(JSON.parse(st.getItem(MARKERS_KEY)).length, 1);
});
test('删除不存在的 id 不改变数组引用', () => {
  const st = memStorage();
  const a = addMarker([], { ...bangkokish, name: 'A' }, st);
  const next = removeMarker(a.list, 'nope', st);
  assert.equal(next, a.list);
});
test('默认名回退为坐标串', () => {
  const st = memStorage();
  const r = addMarker([], { lat: 39.9042, lon: 116.4074 }, st);
  assert.equal(r.marker.name, coordText(39.9042, 116.4074));
  assert.equal(r.marker.label, '39.904°, 116.407°');
});

console.log('\n[markers] 上限与存储降级');
test(`上限 ${MAX_MARKERS}：第 ${MAX_MARKERS + 1} 个被拒绝`, () => {
  const st = memStorage();
  let list = [];
  for (let i = 0; i < MAX_MARKERS; i += 1) {
    list = addMarker(list, { lat: 20 + i * 0.01, lon: 100, name: `P${i}` }, st).list;
  }
  assert.equal(list.length, MAX_MARKERS);
  const r = addMarker(list, { lat: -20, lon: -100, name: 'overflow' }, st);
  assert.equal(r.full, true);
  assert.equal(r.list.length, MAX_MARKERS);
  assert.equal(r.marker, null);
});
test('localStorage 抛错（隐私模式）→ 仅内存，不抛异常', () => {
  const broken = {
    getItem: () => {
      throw new Error('QuotaExceeded');
    },
    setItem: () => {
      throw new Error('QuotaExceeded');
    },
  };
  assert.equal(saveMarkers([], broken), false);
  assert.deepEqual(loadMarkers(broken), []);
  const r = addMarker([], { ...bangkokish, name: 'A' }, broken);
  assert.equal(r.list.length, 1);
  assert.equal(r.persisted, false);
});
test('storage 为 null 也能工作', () => {
  const r = addMarker([], { ...bangkokish, name: 'A' }, null);
  assert.equal(r.list.length, 1);
  assert.equal(r.persisted, false);
  assert.equal(addMarker([], { ...bangkokish }, undefined).persisted, false);
});
test('脏 localStorage：坏 JSON / 脏条目被过滤', () => {
  assert.deepEqual(loadMarkers(memStorage({ [MARKERS_KEY]: '{{{' })), []);
  const dirty = JSON.stringify([
    { name: 'ok', lat: 39.9, lon: 116.4, id: 'a' },
    { lat: 'x', lon: 1 },
    { lat: 500, lon: 1 },
    null,
    { lat: 31.2, lon: 121.5, name: '  上海  ', createdAt: 1 },
  ]);
  const list = sanitizeMarkers(JSON.parse(dirty));
  assert.equal(list.length, 2);
  assert.equal(list[1].name, '上海');
  assert.equal(list[1].createdAt, 1);
  assert.equal(list[0].label, '39.900°, 116.400°');
});

console.log('\n[markers] GeoJSON 导出');
test('FeatureCollection 结构与坐标顺序 [lon, lat]', () => {
  const st = memStorage();
  const a = addMarker([], { ...bangkokish, name: '台基厂', label: '台基厂头条14号院', createdAt: 1700000000000 }, st);
  const gj = toGeoJSON(a.list);
  assert.equal(gj.type, 'FeatureCollection');
  assert.equal(Array.isArray(gj.features), true);
  assert.equal(gj.features.length, 1);
  const f = gj.features[0];
  assert.equal(f.type, 'Feature');
  assert.equal(f.geometry.type, 'Point');
  assert.equal(f.geometry.coordinates[0], 116.4074); // 经度在前
  assert.equal(f.geometry.coordinates[1], 39.9042); // 纬度在后
  assert.equal(f.properties.id, a.marker.id);
  assert.equal(f.properties.name, '台基厂');
  assert.equal(f.properties.label, '台基厂头条14号院');
  assert.equal(f.properties.createdAt, new Date(1700000000000).toISOString());
  // 必须能被 JSON 序列化（浏览器下载走的就是这条路）
  assert.equal(JSON.parse(JSON.stringify(gj)).features.length, 1);
});
test('空列表导出空 features', () => {
  const gj = toGeoJSON([]);
  assert.equal(gj.type, 'FeatureCollection');
  assert.deepEqual(gj.features, []);
});
test('导出保留顺序与全部条目', () => {
  const list = [
    { id: '1', name: 'a', lat: 10, lon: 20, label: 'a', createdAt: 1 },
    { id: '2', name: 'b', lat: -10, lon: -20, label: 'b', createdAt: 2 },
  ];
  const gj = toGeoJSON(list);
  assert.equal(gj.features.length, 2);
  assert.deepEqual(gj.features[1].geometry.coordinates, [-20, -10]);
  assert.equal(gj.features[0].properties.name, 'a');
});

/* ---------------- 汇总 ---------------- */
const total = pass + failures.length;
console.log(`\n[markers] ${pass}/${total} passed`);
if (failures.length) {
  console.error('[markers] FAILED:');
  for (const f of failures) console.error(`  - ${f.name}: ${f.e.message}`);
  process.exit(1);
}
console.log('[markers] OK');
