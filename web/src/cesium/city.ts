/**
 * 城市图层渲染（契约 v1.4 · I）—— 全部走 Primitive，不建 Entity 海。
 *
 * 三类几何，三种轻量画法：
 *   面（choropleth）  Cesium.GeoJsonDataSource（16 个区县，一次性加载）+ 逐要素 material
 *   线（地铁线路）    按 name/ref 分组 → 每组归并相邻 way → 全部塞进 **一个** PolylineCollection
 *   点（地铁站/POI）  **一个** PointPrimitiveCollection，pixelSize 固定（缩放不变）
 *
 * 性能目标：3272 条 way 只产生 1 个 primitive、~3.2 万顶点；开关只切 show，不重建。
 */
import type * as CesiumT from 'cesium';
import type { CityFeature, CityGeoJson, CityLayerItem, LonLat } from '../lib/city';
import { POP_CLASSES, POP_FILL_ALPHA, POP_STROKE_ALPHA, popClass } from '../lib/city';

type CesiumNS = typeof import('cesium');

export interface CityPickHit {
  name: string;
  /** 人类可读类型（地铁站 / 医院 / 高校 …） */
  kind: string;
}

export interface CityLayerStats {
  /** Cesium primitive 数量（开关真正操作的对象） */
  primitives: number;
  /** 集合里的几何对象数（polyline / point / entity） */
  objects: number;
  /** 顶点数（线） */
  vertices: number;
  /** 给人看的聚合说明 */
  note: string;
}

interface Handle {
  show: (on: boolean) => void;
  destroy: () => void;
  stats: CityLayerStats;
}

/** 点类图层的配色（未知类型用默认色兜底） */
const POINT_STYLE: Record<string, { color: string; kind: string }> = {
  'subway-stations': { color: '#3fa9ff', kind: '地铁站' },
  'poi-hospitals': { color: '#ff5a5a', kind: '医院' },
  'poi-universities': { color: '#b06bff', kind: '高校' },
};
const POINT_FALLBACK = { color: '#8fd0ff', kind: '地点' };

/** 线路取不到 colour 时的默认色 */
const LINE_FALLBACK = '#8fb3d9';

/** 顶点焊接精度（度）：OSM way 共用节点是精确相等的，7 位小数足够 */
const WELD = 1e7;

function geomKind(features: CityFeature[]): 'polygon' | 'line' | 'point' | 'none' {
  let poly = false;
  let line = false;
  let point = false;
  for (const f of features) {
    const t = f.geometry?.type;
    if (!t) continue;
    if (t.includes('Polygon')) poly = true;
    else if (t.includes('LineString')) line = true;
    else if (t === 'Point') point = true;
  }
  if (poly) return 'polygon';
  if (line) return 'line';
  if (point) return 'point';
  return 'none';
}

/** MultiPolygon / Polygon → 统一成 polygon 列表，每个 poly 取所有环 */
function polygonRings(coords: unknown, type: string): LonLat[][][] {
  if (!Array.isArray(coords)) return [];
  if (type === 'Polygon') return [coords as LonLat[][]];
  return coords as LonLat[][][];
}

/** LineString / MultiLineString → 线段列表 */
function lineParts(coords: unknown, type: string): LonLat[][] {
  if (!Array.isArray(coords)) return [];
  if (type === 'LineString') return [coords as LonLat[]];
  return coords as LonLat[][];
}

function prop(f: CityFeature, key: string): unknown {
  return f.properties ? f.properties[key] : undefined;
}

function strProp(f: CityFeature, key: string): string {
  const v = prop(f, key);
  return typeof v === 'string' ? v.trim() : '';
}

const weld = (p: LonLat) => `${Math.round(p[0] * WELD)},${Math.round(p[1] * WELD)}`;

/**
 * 把一组线段按端点焊接成长链（OSM 分段 way → 近似连续线路）。
 * 用端点索引做 O(n) 级延伸，不做 O(n²) 全表扫描。
 */
function chainSegments(segs: LonLat[][]): LonLat[][] {
  const byEnd = new Map<string, number[]>();
  segs.forEach((s, i) => {
    if (s.length < 2) return;
    for (const key of [weld(s[0]), weld(s[s.length - 1])]) {
      const arr = byEnd.get(key);
      if (arr) arr.push(i);
      else byEnd.set(key, [i]);
    }
  });
  const used = new Uint8Array(segs.length);
  const nextAt = (p: LonLat, self: number): number => {
    const cand = byEnd.get(weld(p));
    if (!cand) return -1;
    for (const i of cand) if (!used[i] && i !== self) return i;
    return -1;
  };
  const out: LonLat[][] = [];
  for (let i = 0; i < segs.length; i += 1) {
    if (used[i] || segs[i].length < 2) continue;
    used[i] = 1;
    let chain = segs[i].slice();
    // 向后接
    for (;;) {
      const j = nextAt(chain[chain.length - 1], i);
      if (j < 0) break;
      used[j] = 1;
      const s = segs[j];
      chain = weld(s[0]) === weld(chain[chain.length - 1]) ? chain.concat(s.slice(1)) : chain.concat(s.slice(0, -1).reverse());
    }
    // 向前接
    for (;;) {
      const j = nextAt(chain[0], i);
      if (j < 0) break;
      used[j] = 1;
      const s = segs[j];
      chain = weld(s[s.length - 1]) === weld(chain[0]) ? s.slice(0, -1).concat(chain) : s.slice(1).reverse().concat(chain);
    }
    out.push(chain);
  }
  return out;
}

export class CityLayers {
  private readonly C: CesiumNS;
  private readonly viewer: CesiumT.Viewer;
  private readonly layers = new Map<string, Handle>();

  constructor(C: CesiumNS, viewer: CesiumT.Viewer) {
    this.C = C;
    this.viewer = viewer;
  }

  has(id: string): boolean {
    return this.layers.has(id);
  }

  stats(id: string): CityLayerStats | undefined {
    return this.layers.get(id)?.stats;
  }

  /** 当前点选命中的城市点（没有就返回 null，调用方继续走天气查询） */
  pick(pos: CesiumT.Cartesian2): CityPickHit | null {
    try {
      const picked = this.viewer.scene.pick(pos) as { id?: unknown } | undefined;
      const id = picked?.id;
      if (id && typeof id === 'object' && 'kind' in (id as Record<string, unknown>)) {
        const hit = id as { name?: unknown; kind?: unknown };
        return { name: String(hit.name ?? ''), kind: String(hit.kind ?? '') };
      }
    } catch {
      /* 拾取失败不影响地图 */
    }
    return null;
  }

  /** 开/关一个城市图层。数据由调用方（App）负责取+缓存，这里只管画。 */
  async setLayer(item: CityLayerItem, geo: CityGeoJson | null, on: boolean): Promise<CityLayerStats> {
    const existing = this.layers.get(item.id);
    if (!on) {
      existing?.show(false);
      return existing?.stats ?? { primitives: 0, objects: 0, vertices: 0, note: '' };
    }
    if (existing) {
      existing.show(true);
      return existing.stats;
    }
    if (!geo || !Array.isArray(geo.features)) throw new Error('缺少城市图层数据');

    const kind = item.kind === 'choropleth' ? 'choropleth' : geomKind(geo.features);
    let handle: Handle;
    if (kind === 'choropleth') handle = await this.buildChoropleth(item, geo);
    else if (kind === 'polygon') handle = this.buildOutlines(item, geo);
    else if (kind === 'line') handle = this.buildLines(item, geo);
    else if (kind === 'point') handle = this.buildPoints(item, geo);
    else throw new Error(`「${item.name}」没有可渲染的几何`);

    this.layers.set(item.id, handle);
    return handle.stats;
  }

  /** 区县人口：GeoJsonDataSource 一次性装载，逐要素设半透明纯色 + 细边界 */
  private async buildChoropleth(item: CityLayerItem, geo: CityGeoJson): Promise<Handle> {
    const C = this.C;
    const field = item.valueField || 'population';
    // 值先按 name 建索引：GeoJsonDataSource 的 entity.properties 取值要传时间，直接查表更快
    const valueByName = new Map<string, number | null>();
    for (const f of geo.features) {
      const raw = prop(f, field);
      const v = typeof raw === 'number' ? raw : Number(raw);
      valueByName.set(strProp(f, 'name'), Number.isFinite(v) ? v : null);
    }

    const ds = await C.GeoJsonDataSource.load(geo as unknown as object, {
      clampToGround: true,
      stroke: C.Color.WHITE.withAlpha(0.25),
      strokeWidth: 1,
      fill: C.Color.fromCssColorString(POP_CLASSES[0].color).withAlpha(POP_FILL_ALPHA),
    });

    let painted = 0;
    for (const entity of ds.entities.values) {
      if (!entity.polygon) continue;
      const cls = popClass(valueByName.get(entity.name ?? '') ?? null);
      // 缺测：保持透明，不猜一个颜色（Entity 的 material 必须是 MaterialProperty）
      entity.polygon.material = new C.ColorMaterialProperty(
        cls ? C.Color.fromCssColorString(cls.color).withAlpha(POP_FILL_ALPHA) : C.Color.TRANSPARENT,
      );
      if (cls) painted += 1;
    }
    await this.viewer.dataSources.add(ds);

    // 细边界：clampToGround 的面没有描边，单独用一条 PolylineCollection 画（比 Entity 轻）
    const coll = new C.PolylineCollection();
    let rings = 0;
    let vertices = 0;
    const stroke = C.Material.fromType('Color', { color: C.Color.WHITE.withAlpha(POP_STROKE_ALPHA) });
    for (const f of geo.features) {
      if (!f.geometry) continue;
      for (const poly of polygonRings(f.geometry.coordinates, f.geometry.type)) {
        for (const ring of poly) {
          if (!Array.isArray(ring) || ring.length < 3) continue;
          const pos = this.positions(ring);
          coll.add({ positions: pos, width: 1, material: stroke });
          rings += 1;
          vertices += pos.length;
        }
      }
    }
    this.viewer.scene.primitives.add(coll);

    let shown = true;
    return {
      show: (on) => {
        shown = on;
        ds.show = on;
        coll.show = on;
      },
      destroy: () => {
        if (shown) ds.show = false;
        void this.viewer.dataSources.remove(ds, true);
        this.viewer.scene.primitives.remove(coll);
      },
      stats: {
        primitives: 2,
        objects: painted,
        vertices,
        note: `1 个 GeoJsonDataSource（${painted} 个区县着色）+ 1 个 PolylineCollection（${rings} 条边界）`,
      },
    };
  }

  /** 区县边界：只画线，白 1.5px 半透明；一个 PolylineCollection 装全部环 */
  private buildOutlines(item: CityLayerItem, geo: CityGeoJson): Handle {
    const C = this.C;
    const coll = new C.PolylineCollection();
    const material = C.Material.fromType('Color', { color: C.Color.WHITE.withAlpha(0.6) });
    let rings = 0;
    let vertices = 0;
    for (const f of geo.features) {
      if (!f.geometry) continue;
      for (const poly of polygonRings(f.geometry.coordinates, f.geometry.type)) {
        for (const ring of poly) {
          if (!Array.isArray(ring) || ring.length < 3) continue;
          const pos = this.positions(ring);
          coll.add({ positions: pos, width: 1.5, material });
          rings += 1;
          vertices += pos.length;
        }
      }
    }
    this.viewer.scene.primitives.add(coll);
    return {
      show: (on) => {
        coll.show = on;
      },
      destroy: () => {
        this.viewer.scene.primitives.remove(coll);
      },
      stats: {
        primitives: 1,
        objects: rings,
        vertices,
        note: `1 个 PolylineCollection / ${rings} 个环 / ${vertices} 顶点`,
      },
    };
  }

  /**
   * 地铁线路（性能关键）：
   *   3272 条分段 way → 按 name|ref|colour 归组（61 组）
   *   → 组内按端点焊接成长链（相邻 way 合并，减少 polyline 对象与重复顶点）
   *   → 全部塞进 1 个 PolylineCollection（单 primitive、单顶点缓冲）
   * 开关只切 collection.show，永不重建、不重新发请求。
   */
  private buildLines(item: CityLayerItem, geo: CityGeoJson): Handle {
    const C = this.C;
    const groups = new Map<string, { name: string; color: string | null; segs: LonLat[][] }>();

    for (const f of geo.features) {
      if (!f.geometry) continue;
      const name = strProp(f, 'name') || strProp(f, 'ref');
      const colour = strProp(f, 'colour') || strProp(f, 'color');
      // 有名字 → 按名字归组；没名字但有车皮色 → 按颜色归组；否则进兜底组
      const key = name ? `n:${name}` : colour ? `c:${colour.toLowerCase()}` : 'other';
      let g = groups.get(key);
      if (!g) {
        g = { name: name || (colour ? `未知线路 ${colour}` : '未命名线路'), color: colour || null, segs: [] };
        groups.set(key, g);
      }
      if (!g.color && colour) g.color = colour;
      for (const part of lineParts(f.geometry.coordinates, f.geometry.type)) {
        if (Array.isArray(part) && part.length >= 2) g.segs.push(part as LonLat[]);
      }
    }

    const coll = new C.PolylineCollection();
    let objects = 0;
    let vertices = 0;
    let ways = 0;
    const materialCache = new Map<string, CesiumT.Material>();
    const materialFor = (css: string) => {
      const hit = materialCache.get(css);
      if (hit) return hit;
      let color: CesiumT.Color;
      try {
        color = C.Color.fromCssColorString(css);
      } catch {
        color = C.Color.fromCssColorString(LINE_FALLBACK);
      }
      if (!color || color.alpha === 0) color = C.Color.fromCssColorString(LINE_FALLBACK);
      const m = C.Material.fromType('Color', { color });
      materialCache.set(css, m);
      return m;
    };

    for (const g of groups.values()) {
      ways += g.segs.length;
      const material = materialFor(g.color || LINE_FALLBACK);
      for (const chain of chainSegments(g.segs)) {
        const pos = this.positions(chain);
        if (pos.length < 2) continue;
        coll.add({ positions: pos, width: 2, material });
        objects += 1;
        vertices += pos.length;
      }
    }
    this.viewer.scene.primitives.add(coll);

    return {
      show: (on) => {
        coll.show = on;
      },
      destroy: () => {
        this.viewer.scene.primitives.remove(coll);
      },
      stats: {
        primitives: 1,
        objects,
        vertices,
        note: `${ways} 条 way → ${groups.size} 个线路组 → ${objects} 条焊接连线 → 1 个 PolylineCollection / ${vertices} 顶点`,
      },
    };
  }

  /** 点类：一个 PointPrimitiveCollection；pixelSize 为像素，缩放不变大 */
  private buildPoints(item: CityLayerItem, geo: CityGeoJson): Handle {
    const C = this.C;
    const style = POINT_STYLE[item.id] ?? POINT_FALLBACK;
    const color = C.Color.fromCssColorString(style.color);
    const outline = C.Color.WHITE.withAlpha(0.55);
    const coll = new C.PointPrimitiveCollection();
    let n = 0;
    for (const f of geo.features) {
      if (!f.geometry || f.geometry.type !== 'Point') continue;
      const c = f.geometry.coordinates as unknown;
      if (!Array.isArray(c) || typeof c[0] !== 'number' || typeof c[1] !== 'number') continue;
      const name = strProp(f, 'name') || strProp(f, 'nameEn') || `${item.name}（未命名）`;
      coll.add({
        position: C.Cartesian3.fromDegrees(c[0], c[1]),
        color,
        pixelSize: 8,
        outlineColor: outline,
        outlineWidth: 1,
        // id 供给 scene.pick：点选气泡只读它，不建 Entity
        id: { name, kind: style.kind },
      });
      n += 1;
    }
    this.viewer.scene.primitives.add(coll);
    return {
      show: (on) => {
        coll.show = on;
      },
      destroy: () => {
        this.viewer.scene.primitives.remove(coll);
      },
      stats: {
        primitives: 1,
        objects: n,
        vertices: n,
        note: `1 个 PointPrimitiveCollection / ${n} 个点（pixelSize 固定 8px）`,
      },
    };
  }

  private positions(ring: LonLat[]): CesiumT.Cartesian3[] {
    const flat: number[] = [];
    for (const p of ring) {
      if (!Array.isArray(p) || typeof p[0] !== 'number' || typeof p[1] !== 'number') continue;
      flat.push(p[0], p[1]);
    }
    return this.C.Cartesian3.fromDegreesArray(flat);
  }

  /** 销毁全部（Viewer 关闭时） */
  destroy() {
    for (const h of this.layers.values()) h.destroy();
    this.layers.clear();
  }
}
