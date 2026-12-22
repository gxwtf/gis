import { useCallback, useEffect, useRef, useState } from 'react';
import type { GlobeController, CameraState } from './cesium/globe';
import { BUILTIN_BASEMAPS, FALLBACK_FIELD_LAYERS, HOME_VIEW, mergeBasemaps } from './lib/constants';
import {
  FIELD_BBOX,
  apiTs,
  getBasemaps,
  getCityLayer,
  getCityLayers,
  getConfig,
  getField,
  getIonToken,
  getLayers,
  getPrecip,
  getRadar,
  getReverse,
  getSatellite,
} from './lib/api';
import type {
  BasemapDesc,
  FieldData,
  FieldVar,
  LayerCatalogItem,
  PrecipData,
  RadarData,
  ReverseResult,
  SatelliteData,
} from './lib/types';
import {
  addMarker,
  coordText,
  downloadGeoJSON,
  isSameSpot,
  loadMarkers,
  MARKERS_VISIBLE_KEY,
  MAX_MARKERS,
  removeMarker,
  saveMarkers,
  type SavedMarker,
} from './lib/markers';
import {
  CITY_CODE,
  CITY_NAME,
  POP_CLASSES,
  popLegendGradient,
  popLegendTicks,
  type CityLayerItem,
} from './lib/city';
import { TopBar } from './components/TopBar';
import {
  LayerPanel,
  type CatalogLayerState,
  type LayerKey,
  type Toggle3DKey,
} from './components/LayerPanel';
import { RadarBar } from './components/RadarBar';
import { MapLegend, type LegendEntry } from './components/MapLegend';
import { getScale, scaleCssGradient, scaleTicks } from './lib/scales';
import { fmtFieldTime } from './lib/format';
import {
  contourIntervalFor,
  fieldRenderNote,
  getFieldRenderMode,
  isFieldModePinned,
  layeredLegend,
  setFieldModePinned,
  setFieldRenderMode,
  syncAutoFieldMode,
  type FieldRenderMode,
} from './lib/field';
import { WeatherPanel, type WeatherTarget } from './components/WeatherPanel';
import { StatusBar } from './components/StatusBar';
import { CityBar } from './components/CityBar';
import { ErrorPage } from './components/ErrorPage';

type Toast = { id: number; msg: string; kind: 'info' | 'err' };

/** 初始化/运行期致命错误 → 整页错误页 */
type Fatal = { title: string; message: string; detail?: string; code?: string };

/** 已知噪音，不弹提示（避免刷屏掩盖真问题） */
const IGNORE_ERRORS = [
  /ResizeObserver loop/i,
  /^Script error\.?$/i,
  /AbortError/i,
  /The play\(\) request was interrupted/i,
  /Importing a module script failed/i, // 已有专门的引擎加载错误处理
];

function isIgnorable(msg: string) {
  return IGNORE_ERRORS.some((r) => r.test(msg));
}

/** v1.5：三维开关的本地偏好（刷新后保留；默认关） */
const PREF_3D: Record<'terrain' | 'buildings', string> = {
  terrain: 'gxgis.3d.terrain',
  buildings: 'gxgis.3d.buildings',
};

function readPref(key: string): boolean {
  try {
    return window.localStorage.getItem(key) === '1';
  } catch {
    return false;
  }
}

function writePref(key: string, on: boolean) {
  try {
    window.localStorage.setItem(key, on ? '1' : '0');
  } catch {
    /* 隐私模式/localStorage 不可用：静默忽略，不影响功能 */
  }
}

/** 收集到 window.__gisErrors 便于线上排障（最多 20 条） */
function pushDiagnostic(line: string) {
  const w = window as unknown as { __gisErrors?: string[] };
  const arr = w.__gisErrors ?? (w.__gisErrors = []);
  arr.push(line);
  if (arr.length > 20) arr.shift();
}

export default function App() {
  const stageRef = useRef<HTMLDivElement>(null);
  const globeRef = useRef<GlobeController | null>(null);
  const radarRef = useRef<RadarData | null>(null);
  const satRef = useRef<SatelliteData | null>(null);
  const precipRef = useRef<PrecipData | null>(null);
  const readyRef = useRef(false);
  const fatalRef = useRef<Fatal | null>(null);
  const firstFrameRef = useRef(false);

  const [ready, setReady] = useState(false);
  const [bootDone, setBootDone] = useState(false);
  const [slowHint, setSlowHint] = useState(false);
  const [fatal, setFatal] = useState<Fatal | null>(null);
  const [cam, setCam] = useState<CameraState>({ lon: HOME_VIEW.lon, lat: HOME_VIEW.lat, height: HOME_VIEW.height, heading: 0 });

  const [basemaps, setBasemaps] = useState<BasemapDesc[]>(BUILTIN_BASEMAPS);
  const [basemapId, setBasemapId] = useState('esri-imagery');
  const [panelOpen, setPanelOpen] = useState(false);
  const [layers, setLayers] = useState<Record<LayerKey, boolean>>({
    borders: false,
    labels: false,
    satellite: false,
    radar: false,
    precip: false,
  });

  /** v1.5：三维开关（地形起伏 / 3D 建筑），默认全关；可用性由 /api/config + token 决定 */
  const [three, setThree] = useState<Record<Toggle3DKey, boolean>>({ terrain: false, buildings: false });
  const [threeBusy, setThreeBusy] = useState<Record<Toggle3DKey, boolean>>({ terrain: false, buildings: false });
  const [threeAvail, setThreeAvail] = useState<Record<Toggle3DKey, boolean>>({
    terrain: false,
    buildings: false,
  });
  const threeRef = useRef<Record<Toggle3DKey, boolean>>({ terrain: false, buildings: false });

  /**
   * v1.7 气象场渲染模式：运行时四档（分层/等值线/纯线/渐变）。
   * 开机默认 layered；≥2 个 field 图层自动切 lines；用户手动改过就 pin 住不再自动。
   */
  const [fieldMode, setFieldMode] = useState<FieldRenderMode>(() => getFieldRenderMode());
  const [fieldModePinned, setFieldModePinnedState] = useState<boolean>(() => isFieldModePinned());
  /** 自动档判定用的「当前生效模式」镜像（effect 里比较是否真的变了） */
  const fieldModeRef = useRef<FieldRenderMode>(fieldMode);

  /** 契约 v1.3：/api/layers 图层目录（默认关闭，见 catalogStates） */
  const [catalog, setCatalog] = useState<LayerCatalogItem[]>([]);
  const [catalogLoading, setCatalogLoading] = useState(true);
  const [catalogError, setCatalogError] = useState('');
  const [catalogStates, setCatalogStates] = useState<Record<string, CatalogLayerState>>({});
  /** 同一 var 的气象场复用 20 分钟（与 api.ts 缓存对齐） */
  const fieldCache = useRef<Map<string, { at: number; data: FieldData }>>(new Map());
  const FIELD_CACHE_TTL = 20 * 60 * 1000;
  /** 开关处理函数里读取最新状态（避免把 catalogStates 塞进依赖） */
  const catalogStatesRef = useRef<Record<string, CatalogLayerState>>({});

  /** 契约 v1.4：城市数据包（北京）。目录 + GeoJSON 均由 api.ts 缓存 5 分钟 */
  const [cityCatalog, setCityCatalog] = useState<CityLayerItem[]>([]);
  const [cityLoading, setCityLoading] = useState(true);
  const [cityError, setCityError] = useState('');
  const [cityStates, setCityStates] = useState<Record<string, CatalogLayerState>>({});
  const cityStatesRef = useRef<Record<string, CatalogLayerState>>({});
  /** 点选城市点图层的小气泡（canvas 像素坐标） */
  const [pointTip, setPointTip] = useState<{
    x: number;
    y: number;
    name: string;
    kind: string;
  } | null>(null);

  const [radar, setRadar] = useState<RadarData | null>(null);
  const [radarIdx, setRadarIdx] = useState(0);
  const [radarPlaying, setRadarPlaying] = useState(false);
  const [radarLoading, setRadarLoading] = useState(false);
  const [radarErr, setRadarErr] = useState('');

  const [satelliteDate, setSatelliteDate] = useState<string | undefined>();
  const [precipNote, setPrecipNote] = useState<string | undefined>();
  const [target, setTarget] = useState<WeatherTarget | null>(null);
  const [activeCity, setActiveCity] = useState<string | undefined>();
  const [dataTs, setDataTs] = useState<number | null>(null);
  const [toast, setToast] = useState<Toast | null>(null);

  /** v1.6 选中位置的逆地理结果（null = 未部署/失败 → 显示坐标） */
  const [place, setPlace] = useState<ReverseResult | null>(null);
  const [placeLoading, setPlaceLoading] = useState(false);
  /** 逆地理请求序号：连点时只认最后一次 */
  const placeSeq = useRef(0);

  /** v1.6「我的标记」：内存为准，localStorage 尽力持久化 */
  const [markers, setMarkers] = useState<SavedMarker[]>(() => loadMarkers());
  const [markersVisible, setMarkersVisible] = useState(() => {
    try {
      return window.localStorage.getItem(MARKERS_VISIBLE_KEY) !== '0';
    } catch {
      return true;
    }
  });
  const markersRef = useRef<SavedMarker[]>(markers);
  markersRef.current = markers;

  const toastTimer = useRef<number | null>(null);
  const lastToastRef = useRef<{ msg: string; at: number }>({ msg: '', at: 0 });
  const notify = useCallback((msg: string, kind: 'info' | 'err' = 'info') => {
    // 同一条消息 6 秒内不重复弹（瓦片错误会连续触发）
    const now = Date.now();
    if (lastToastRef.current.msg === msg && now - lastToastRef.current.at < 6000) return;
    lastToastRef.current = { msg, at: now };
    setToast({ id: now, msg, kind });
    if (toastTimer.current) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(null), kind === 'err' ? 4200 : 2400);
  }, []);

  const showFatal = useCallback((f: Fatal) => {
    if (fatalRef.current) return; // 只保留第一现场
    fatalRef.current = f;
    setFatal(f);
    setBootDone(true);
    const boot = document.getElementById('boot');
    if (boot) boot.remove();
  }, []);

  /** 全局错误兜底：未就绪 → 错误页；已就绪 → Toast（契约 v1.1 E-4） */
  const reportError = useCallback(
    (msg: string, detail = '') => {
      const clean = msg || '未知错误';
      if (isIgnorable(clean)) return;
      pushDiagnostic(`[${new Date().toISOString()}] ${clean}${detail ? `\n${detail}` : ''}`);
      console.error('[gis]', clean, detail);
      if (!readyRef.current && !fatalRef.current) {
        showFatal({ title: '页面运行出错', message: clean, detail, code: 'RUNTIME' });
        return;
      }
      notify(`脚本错误：${clean.slice(0, 60)}`, 'err');
    },
    [notify, showFatal],
  );

  useEffect(() => {
    const onError = (ev: ErrorEvent) => {
      const err = ev.error as Error | undefined;
      const msg = ev.message || err?.message || '未知脚本错误';
      const detail = String(err?.stack || `${ev.filename || '?'}:${ev.lineno || 0}:${ev.colno || 0}`);
      reportError(msg, detail);
    };
    const onRejection = (ev: PromiseRejectionEvent) => {
      const r = ev.reason as { message?: string; stack?: string } | string | undefined;
      const msg = typeof r === 'string' ? r : r?.message || '未处理的 Promise 拒绝';
      reportError(msg, typeof r === 'string' ? '' : String(r?.stack || ''));
    };
    window.addEventListener('error', onError);
    window.addEventListener('unhandledrejection', onRejection);
    return () => {
      window.removeEventListener('error', onError);
      window.removeEventListener('unhandledrejection', onRejection);
    };
  }, [reportError]);

  /** 逆地理 → 面板标题 + pin 文字；失败保留坐标，不打断任何流程 */
  const reverseLookup = useCallback(async (lat: number, lon: number) => {
    const seq = ++placeSeq.current;
    setPlaceLoading(true);
    const r = await getReverse(lat, lon);
    if (seq !== placeSeq.current) return; // 已被新的点取代
    setPlaceLoading(false);
    setPlace(r);
    if (r?.name) globeRef.current?.setMarkerLabel(r.name);
  }, []);

  /** 地图选点：pin 立刻落地（坐标），地名随后补上 */
  const pickPoint = useCallback(
    (lat: number, lon: number) => {
      setPointTip(null);
      setActiveCity(undefined);
      setPlace(null);
      setTarget({ lat, lon, label: '选定位置' });
      globeRef.current?.setMarker(lon, lat);
      void reverseLookup(lat, lon);
    },
    [reverseLookup],
  );

  /** 收藏当前选中点（同名同址会覆盖，不产生重复） */
  const saveCurrentMarker = useCallback(
    (name: string) => {
      const t = target;
      if (!t) return;
      const label = place?.name || coordText(t.lat, t.lon);
      const res = addMarker(markersRef.current, { name, lat: t.lat, lon: t.lon, label });
      if (res.full) {
        notify(`最多保存 ${MAX_MARKERS} 个标记，请先删除一些`, 'err');
        return;
      }
      setMarkers(res.list);
      markersRef.current = res.list;
      const ok = saveMarkers(res.list);
      globeRef.current?.syncSavedMarkers(res.list, markersVisible);
      notify(
        !ok
          ? '浏览器限制了本地存储，标记仅在本次打开期间有效'
          : res.duplicate
            ? '该位置已有标记，已更新名称'
            : '已收藏到「我的标记」',
        ok ? 'info' : 'err',
      );
    },
    [target, place, markersVisible, notify],
  );

  const toggleMarkersVisible = useCallback(
    (on: boolean) => {
      setMarkersVisible(on);
      try {
        window.localStorage.setItem(MARKERS_VISIBLE_KEY, on ? '1' : '0');
      } catch {
        /* 静默 */
      }
      globeRef.current?.setSavedMarkersVisible(on);
      if (!on) setActiveCity(undefined);
    },
    [],
  );

  /** 飞到已保存标记（不写 localStorage，只是视角跳转） */
  const locateMarker = useCallback(
    (m: SavedMarker) => {
      const c = globeRef.current;
      if (!c) {
        notify('地球尚未加载完成', 'err');
        return;
      }
      c.flyTo(m.lon, m.lat, 40000);
      c.setMarker(m.lon, m.lat, m.name);
      setTarget({ lat: m.lat, lon: m.lon, label: m.name });
      setActiveCity(undefined);
      setPlace(null);
      void reverseLookup(m.lat, m.lon);
    },
    [notify, reverseLookup],
  );

  const deleteMarker = useCallback(
    (id: string) => {
      const next = removeMarker(markersRef.current, id);
      setMarkers(next);
      markersRef.current = next;
      globeRef.current?.syncSavedMarkers(next, markersVisible);
      notify('已删除标记');
    },
    [markersVisible, notify],
  );

  const exportMarkers = useCallback(() => {
    if (!markersRef.current.length) return;
    downloadGeoJSON(markersRef.current);
    notify(`已导出 ${markersRef.current.length} 个标记（markers.geojson）`);
  }, [notify]);

  /** 标记列表 → Cesium 实体组（新增/删除/改名才动实体，切开关只改 show） */
  useEffect(() => {
    if (!ready) return;
    globeRef.current?.syncSavedMarkers(markers, markersVisible);
  }, [markers, markersVisible, ready]);

  /** 创建 Cesium：先配置(/api/config → /api/ion-token)，再建 Viewer（动态 import） */
  useEffect(() => {
    let disposed = false;
    let ctrl: GlobeController | null = null;
    (async () => {
      try {
        // 1) 公开配置 + 引擎并行拉取；config 失败返回 null → 与「无 Ion」等价，静默走椭球
        const [cfg, engine] = await Promise.all([getConfig(2500), import('./cesium/globe')]);
        if (disposed) return;
        let ionToken = '';
        if (cfg?.ionTokenPresent === true) {
          ionToken = await getIonToken(2500);
          if (disposed) return;
          if (ionToken) window.__ION_TOKEN__ = ionToken;
        }

        // 2) 建 Viewer（WebGL 探测/构造失败都会抛 GlobeInitError）
        const { GlobeController: GC } = engine;
        if (disposed || !stageRef.current) return;
        ctrl = await GC.create(
          stageRef.current,
          {
            onPick: (lat, lon) => {
              pickPoint(lat, lon);
            },
            onCityPoint: (hit) => setPointTip(hit),
            onCamera: (s) => setCam(s),
            onFirstFrame: () => {
              firstFrameRef.current = true;
              setBootDone(true);
              setSlowHint(false);
            },
            onTileError: () => notify('底图加载失败，请检查网络后切换底图', 'err'),
          },
          {
            ionToken,
            terrainEnabled: cfg?.terrainEnabled === true && !!ionToken,
            buildingsEnabled: cfg?.buildingsEnabled === true && !!ionToken,
          },
        );
        if (disposed) {
          ctrl.destroy();
          return;
        }
        const gc = ctrl;
        globeRef.current = gc;
        readyRef.current = true;
        setReady(true);

        // v1.5：三维开关可用性（后端 config + token）→ 不可用则面板置灰
        const avail: Record<Toggle3DKey, boolean> = {
          terrain: gc.terrainAvailable,
          buildings: gc.buildingsAvailable,
        };
        setThreeAvail(avail);
        // 恢复本地偏好（默认关）；存了偏好但当前不可用 → 静默忽略
        const want: Record<Toggle3DKey, boolean> = {
          terrain: avail.terrain && readPref(PREF_3D.terrain),
          buildings: avail.buildings && readPref(PREF_3D.buildings),
        };
        if (want.terrain || want.buildings) {
          threeRef.current = want;
          setThree(want);
          for (const k of ['terrain', 'buildings'] as Toggle3DKey[]) {
            if (!want[k]) continue;
            const label = k === 'terrain' ? '地形起伏' : '3D 建筑';
            const run = k === 'terrain' ? gc.setTerrain(true) : gc.setBuildings(true);
            run.catch((e: unknown) => {
              setThree((t) => ({ ...t, [k]: false }));
              threeRef.current = { ...threeRef.current, [k]: false };
              writePref(PREF_3D[k], false);
              notify(`${label}恢复失败：${(e as Error)?.message || '请稍后重试'}`, 'err');
            });
          }
        }

        getBasemaps()
          .then((list) => {
            // 后端目录缺 opentopomap 等条目时本地补齐（不改后端）
            const merged = mergeBasemaps(list);
            gc.setBasemapList(merged);
            setBasemaps([...gc.basemaps]);
          })
          .catch(() => {
            /* 后端未就绪：用内置底图 */
          });
      } catch (e) {
        if (disposed) return;
        const err = e as { code?: string; message?: string; detail?: string; stack?: string };
        const code = err?.code || 'INIT_FAILED';
        pushDiagnostic(`[${new Date().toISOString()}] init ${code}: ${err?.stack || err?.message || e}`);
        console.error('[globe] init failed', e);
        showFatal({
          code,
          title: code === 'WEBGL_UNAVAILABLE' ? '无法启用 WebGL 渲染' : '地球引擎初始化失败',
          message:
            code === 'WEBGL_UNAVAILABLE'
              ? '当前浏览器不支持 WebGL 硬件渲染，请用 Safari 或 Chrome 打开。'
              : `${err?.message || '地球未能启动'}，请用 Safari 或 Chrome 打开，或点击重试。`,
          detail: String(err?.detail || err?.stack || err?.message || ''),
        });
      }
    })();
    return () => {
      disposed = true;
      readyRef.current = false;
      ctrl?.destroy();
      globeRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** 加载遮罩 6 秒兜底：即使 onFirstFrame 没触发也淡出（契约 v1.1 E-1） */
  useEffect(() => {
    const t = window.setTimeout(() => {
      if (firstFrameRef.current) return;
      setBootDone(true);
      setSlowHint(true);
    }, 6000);
    return () => window.clearTimeout(t);
  }, []);

  /** 右下角「渲染较慢」小字：20 秒后自动收起 */
  useEffect(() => {
    if (!slowHint) return;
    const t = window.setTimeout(() => setSlowHint(false), 20000);
    return () => window.clearTimeout(t);
  }, [slowHint]);

  useEffect(() => {
    const boot = document.getElementById('boot');
    if (!boot) return;
    if (bootDone) {
      boot.style.opacity = '0';
      window.setTimeout(() => boot.remove(), 500);
    }
  }, [bootDone]);

  /** 雷达帧切换 */
  useEffect(() => {
    if (layers.radar) globeRef.current?.showRadarFrame(radarIdx);
  }, [radarIdx, layers.radar, radar]);

  /** 播放循环 */
  useEffect(() => {
    if (!radarPlaying || !radar || radar.frames.length < 2) return;
    const id = window.setInterval(() => {
      setRadarIdx((i) => (i + 1) % radar.frames.length);
    }, 800);
    return () => window.clearInterval(id);
  }, [radarPlaying, radar]);

  const ensureRadar = useCallback(async (): Promise<RadarData | null> => {
    if (radarRef.current) {
      globeRef.current?.setRadar(radarRef.current);
      return radarRef.current;
    }
    setRadarLoading(true);
    setRadarErr('');
    try {
      const d = await getRadar();
      radarRef.current = d;
      setRadar(d);
      globeRef.current?.setRadar(d);
      setDataTs(d.generated ?? apiTs());
      // 默认停在「实况最后一帧」：跨到预报时按下去就是预报
      const firstFuture = d.frames.findIndex((f) => f.type !== 'past');
      const base = firstFuture > 0 ? firstFuture - 1 : d.frames.length - 1;
      setRadarIdx(Math.max(0, base));
      return d;
    } catch (e) {
      setRadarErr((e as Error).message || '雷达数据加载失败');
      return null;
    } finally {
      setRadarLoading(false);
    }
  }, []);

  useEffect(() => {
    threeRef.current = three;
  }, [three]);

  useEffect(() => {
    catalogStatesRef.current = catalogStates;
  }, [catalogStates]);

  useEffect(() => {
    cityStatesRef.current = cityStates;
  }, [cityStates]);

  /** 气泡 4 秒自动消失，点别处/切图层也会清（见 pickPoint / onCityToggle） */
  useEffect(() => {
    if (!pointTip) return;
    const t = window.setTimeout(() => setPointTip(null), 4000);
    return () => window.clearTimeout(t);
  }, [pointTip]);

  /** 图层目录：启动时拉一次（api.ts 内 20 分钟缓存，重开面板不重复请求） */
  const loadCatalog = useCallback(async () => {
    setCatalogLoading(true);
    setCatalogError('');
    try {
      const list = await getLayers();
      // 原有开关已覆盖的 id（卫星云图 / 降水强度…）不再重复出现在目录里
      const legacy = new Set<string>(['borders', 'labels', 'satellite', 'radar', 'precip']);
      const fromApi = list.filter(
        (x) =>
          x &&
          typeof x.id === 'string' &&
          !legacy.has(x.id) &&
          (x.type === 'gibs' || x.type === 'field'),
      );
      // 目录还没收录 field 项时用本地定义兜底（同 fieldVar 以后端为准）
      const fieldVars = new Set(
        fromApi.filter((x) => x.type === 'field').map((x) => String(x.fieldVar || '')),
      );
      const fallback = FALLBACK_FIELD_LAYERS.filter(
        (x) => !fieldVars.has(String(x.fieldVar || '')) && !fromApi.some((y) => y.id === x.id),
      );
      const usable = [...fromApi, ...fallback];
      setCatalog(usable);
      setCatalogStates((s) => {
        const next = { ...s };
        // 契约 I-5：新增图层默认关闭，避免一上来把地球盖住
        for (const item of usable) if (!next[item.id]) next[item.id] = { on: false, busy: false };
        return next;
      });
    } catch (e) {
      const err = e as { code?: string; status?: number; message?: string };
      const notReady = err?.code === 'NOT_FOUND' || err?.status === 404;
      setCatalogError(notReady ? '后端暂未发布图层目录接口' : err?.message || '图层目录加载失败');
    } finally {
      setCatalogLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadCatalog();
  }, [loadCatalog]);

  /** 目录图层开关：先转 spinner，成功才真正打开；失败 Toast + 弹回（禁止假开启） */
  const onCatalogToggle = useCallback(
    async (item: LayerCatalogItem, on: boolean) => {
      const c = globeRef.current;
      if (!c) {
        notify('地球尚未加载完成', 'err');
        return;
      }
      const prevOn = !!catalogStatesRef.current[item.id]?.on;
      setCatalogStates((s) => ({
        ...s,
        [item.id]: { ...(s[item.id] ?? { on: prevOn }), on: prevOn, busy: true },
      }));
      try {
        if (item.type === 'gibs') {
          c.setGibsLayer(item, on);
          setCatalogStates((s) => ({ ...s, [item.id]: { ...(s[item.id] ?? {}), on, busy: false } }));
        } else if (item.type === 'field') {
          const v = String(item.fieldVar || 'temp');
          if (!['temp', 'pressure', 'wind', 'sst'].includes(v)) {
            throw new Error(`暂不支持的变量：${v}`);
          }
          const fbbox = Array.isArray(item.bbox) && item.bbox.length === 4
            ? (item.bbox as [number, number, number, number])
            : FIELD_BBOX;
          const ckey = `${v}:${fbbox.join(',')}`;
          const hit = fieldCache.current.get(ckey);
          let data: FieldData | null =
            hit && Date.now() - hit.at < FIELD_CACHE_TTL ? hit.data : null;
          if (on && !data) {
            data = await getField(v as FieldVar, fbbox);
            fieldCache.current.set(ckey, { at: Date.now(), data });
          }
          await c.setFieldLayer(item, data, on);
          setCatalogStates((s) => {
            const old = s[item.id] ?? {};
            return {
              ...s,
              [item.id]: {
                on,
                busy: false,
                time: on ? data?.time : old.time,
                note: on ? data?.note || item.note : old.note,
              },
            };
          });
          if (on) setDataTs(apiTs());
        } else {
          throw new Error(`暂不支持的图层类型：${item.type}`);
        }
      } catch (e) {
        setCatalogStates((s) => ({
          ...s,
          [item.id]: { ...(s[item.id] ?? {}), on: false, busy: false },
        }));
        const err = e as { code?: string; status?: number; message?: string };
        const notReady = err?.code === 'NOT_FOUND' || err?.status === 404;
        notify(notReady ? `「${item.name}」数据接口暂未上线` : err?.message || `「${item.name}」加载失败`, 'err');
      }
    },
    [notify],
  );

  /** 城市图层目录：启动时拉一次（5 分钟缓存，重开面板不重复请求） */
  const loadCityCatalog = useCallback(async () => {
    setCityLoading(true);
    setCityError('');
    try {
      const list = await getCityLayers(CITY_CODE);
      setCityCatalog(list);
      // 默认全关：不覆盖已有状态（从关到开要用户点）
      setCityStates((s) => {
        const next = { ...s };
        for (const item of list) if (!next[item.id]) next[item.id] = { on: false, busy: false };
        return next;
      });
    } catch (e) {
      const err = e as { code?: string; status?: number; message?: string };
      const notReady = err?.code === 'NOT_FOUND' || err?.status === 404;
      setCityError(notReady ? '后端暂未发布城市数据接口' : err?.message || '城市图层加载失败');
    } finally {
      setCityLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadCityCatalog();
  }, [loadCityCatalog]);

  /**
   * 城市图层开关：先转 spinner，拿到 GeoJSON + 建好 primitive 才真正打开；
   * 失败 Toast + 开关弹回（与目录图层同一套规矩）。
   */
  const onCityToggle = useCallback(
    async (item: CityLayerItem, on: boolean) => {
      const c = globeRef.current;
      if (!c) {
        notify('地球尚未加载完成', 'err');
        return;
      }
      const prevOn = !!cityStatesRef.current[item.id]?.on;
      setCityStates((s) => ({
        ...s,
        [item.id]: { ...(s[item.id] ?? { on: prevOn }), on: prevOn, busy: true },
      }));
      try {
        if (!on) {
          await c.city.setLayer(item, null, false);
          setCityStates((s) => ({ ...s, [item.id]: { ...(s[item.id] ?? {}), on: false, busy: false } }));
          setPointTip(null);
          return;
        }
        const geo = await getCityLayer(item.id); // 5 分钟内存缓存
        const stats = await c.city.setLayer(item, geo, true);
        console.info(`[city] ${item.id} ${stats.note}`);
        setCityStates((s) => ({ ...s, [item.id]: { ...(s[item.id] ?? {}), on: true, busy: false } }));
        setDataTs(apiTs());
      } catch (e) {
        setCityStates((s) => ({
          ...s,
          [item.id]: { ...(s[item.id] ?? {}), on: false, busy: false },
        }));
        const err = e as { code?: string; status?: number; message?: string };
        const notReady = err?.code === 'NOT_FOUND' || err?.status === 404;
        notify(
          notReady ? `「${item.name}」数据接口暂未上线` : err?.message || `「${item.name}」加载失败`,
          'err',
        );
      }
    },
    [notify],
  );

  /** 当前打开的 field 图层数（自动降级判定的唯一依据） */
  const openFieldCount = catalog.reduce(
    (n, item) => n + (item.type === 'field' && catalogStates[item.id]?.on ? 1 : 0),
    0,
  );
  const openFieldCountRef = useRef(openFieldCount);
  openFieldCountRef.current = openFieldCount;

  /** 图层增减 → 未 pin 时跟随自动档，并立刻重绘已打开的场（不等重新开关） */
  useEffect(() => {
    const next = syncAutoFieldMode(openFieldCount);
    setFieldModePinnedState(isFieldModePinned());
    if (next !== fieldModeRef.current) {
      fieldModeRef.current = next;
      setFieldMode(next);
      void globeRef.current?.rerenderFieldLayers();
    }
  }, [openFieldCount]);

  /** 手动选档：写 localStorage 并 pin（此后不再自动切换） */
  const onFieldMode = useCallback((mode: FieldRenderMode) => {
    if (mode === fieldModeRef.current && isFieldModePinned()) return;
    setFieldRenderMode(mode);
    fieldModeRef.current = mode;
    setFieldMode(mode);
    setFieldModePinnedState(true);
    void globeRef.current?.rerenderFieldLayers();
  }, []);

  /** 「自动」开关：开 = 解除 pin 并立即按图层数重算；关 = 保持当前档并 pin */
  const onFieldModeAuto = useCallback((auto: boolean) => {
    const next = setFieldModePinned(!auto, openFieldCountRef.current);
    setFieldModePinnedState(isFieldModePinned());
    if (next !== fieldModeRef.current) {
      fieldModeRef.current = next;
      setFieldMode(next);
      void globeRef.current?.rerenderFieldLayers();
    }
  }, []);

  const onToggleLayer = useCallback(
    async (key: LayerKey, on: boolean) => {
      const c = globeRef.current;
      setLayers((l) => ({ ...l, [key]: on }));
      if (!c) return;
      try {
        if (key === 'borders') {
          // 契约 v1.1 E-4：/api/borders 失败静默降级，地球照常
          const ok = await c.setBorders(on);
          if (on && !ok) {
            setLayers((l) => ({ ...l, borders: false }));
            notify('省界数据暂不可用，其余功能正常', 'info');
          }
        } else if (key === 'labels') {
          c.setLabels(on);
        } else if (key === 'satellite') {
          if (on) {
            let d = satRef.current;
            if (!d) {
              d = await getSatellite();
              satRef.current = d;
              setSatelliteDate(d.date);
              setDataTs(apiTs());
            }
            c.setSatellite(d, true);
          } else {
            c.setSatellite(satRef.current, false);
          }
        } else if (key === 'precip') {
          // 契约 v1.2：GIBS IMERG，约 3 小时延迟；失败不返回坏模板（后端探测过上游）
          if (on) {
            let d = precipRef.current;
            if (!d) {
              d = await getPrecip();
              precipRef.current = d;
              setPrecipNote(d.note);
              setDataTs(apiTs());
            }
            c.setPrecip(d, true);
          } else {
            c.setPrecip(precipRef.current, false);
          }
        } else if (key === 'radar') {
          if (on) {
            const d = await ensureRadar();
            if (!d) {
              setLayers((l) => ({ ...l, radar: false }));
              setRadarPlaying(false);
              return;
            }
            c.setRadarVisible(true);
            setRadarPlaying(true);
          } else {
            c.setRadarVisible(false);
            setRadarPlaying(false);
          }
        }
      } catch (e) {
        setLayers((l) => ({ ...l, [key]: false }));
        notify((e as Error).message || '图层加载失败', 'err');
      }
    },
    [ensureRadar, notify],
  );

  /**
   * v1.5：三维开关（地形起伏 / 3D 建筑）。
   * 不重建 Viewer、不重置相机；失败保持原状态 + Toast（禁止假开启），成功才写 localStorage。
   */
  const onToggle3D = useCallback(
    async (key: Toggle3DKey, on: boolean) => {
      const c = globeRef.current;
      if (!c) {
        notify('地球尚未加载完成', 'err');
        return;
      }
      const allow = key === 'terrain' ? c.terrainAvailable : c.buildingsAvailable;
      if (!allow) {
        notify('未配置 Cesium Ion token，三维功能不可用', 'err');
        return;
      }
      const prev = threeRef.current[key];
      if (prev === on) return;
      setThreeBusy((b) => ({ ...b, [key]: true }));
      try {
        if (key === 'terrain') await c.setTerrain(on);
        else await c.setBuildings(on);
        const next = { ...threeRef.current, [key]: on };
        threeRef.current = next;
        setThree(next);
        writePref(PREF_3D[key], on);
        notify(
          key === 'terrain'
            ? on
              ? '地形起伏已开启'
              : '地形起伏已关闭，回到椭球'
            : on
              ? '3D 建筑已开启，放大到城市级可见'
              : '3D 建筑已关闭',
        );
      } catch (e) {
        // 弹回原状态（不写偏好），并提示失败原因
        const back = { ...threeRef.current, [key]: prev };
        threeRef.current = back;
        setThree(back);
        writePref(PREF_3D[key], prev);
        notify(
          `${key === 'terrain' ? '地形起伏' : '3D 建筑'}切换失败：${(e as Error)?.message || '请稍后重试'}`,
          'err',
        );
      } finally {
        setThreeBusy((b) => ({ ...b, [key]: false }));
      }
    },
    [notify],
  );

  const onChangeBasemap = useCallback((id: string) => {
    globeRef.current?.setBasemap(id);
    setBasemapId(id);
    const def = basemaps.find((b) => b.id === id);
    if (def?.attribution) setDataTs((v) => v ?? apiTs());
  }, [basemaps]);

  const locate = useCallback(
    (lon: number, lat: number, label?: string, height = 120000) => {
      const c = globeRef.current;
      if (!c) {
        notify('地球尚未加载完成', 'err');
        return;
      }
      c.flyTo(lon, lat, height);
      c.setMarker(lon, lat, label);
      setTarget({ lat, lon, label });
      setActiveCity(undefined);
      setPlace(null);
      void reverseLookup(lat, lon);
    },
    [notify],
  );

  const onCity = useCallback(
    (city: { name: string; lon: number; lat: number }) => {
      globeRef.current?.flyTo(city.lon, city.lat, 90000);
      globeRef.current?.setMarker(city.lon, city.lat, city.name);
      setTarget({ lat: city.lat, lon: city.lon, label: city.name });
      setActiveCity(city.name);
    },
    [],
  );

  const screenshot = useCallback(async () => {
    const c = globeRef.current;
    if (!c) return;
    try {
      const dataUrl = c.captureScreenshot();
      const blob = await (await fetch(dataUrl)).blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      const stamp = new Date();
      const pad = (n: number) => (n < 10 ? `0${n}` : `${n}`);
      a.href = url;
      a.download = `广学GIS_${stamp.getFullYear()}${pad(stamp.getMonth() + 1)}${pad(stamp.getDate())}_${pad(stamp.getHours())}${pad(stamp.getMinutes())}${pad(stamp.getSeconds())}.png`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 8000);
      notify('截图已保存（含水印）');
    } catch (e) {
      notify(`截图失败：${(e as Error).message}`, 'err');
    }
  }, [notify]);

  /** 图例：雷达/降水沿用 v1.2，新增图层按 scales.ts 生成；最多展示 3 个由 MapLegend 折叠 */
  const legendEntries: LegendEntry[] = [];
  if (layers.radar) {
    legendEntries.push({
      key: 'radar',
      title: '雷达回波',
      attribution: 'RainViewer',
      dotColor: '#35c3ff',
      barClass: 'radar',
      tickLabels: ['弱', '中', '强'],
      note: '透明 = 当前时刻无回波，并非加载失败。实况 + 短时预报，约 10 分钟更新。',
    });
  }
  if (layers.precip) {
    legendEntries.push({
      key: 'precip',
      title: '降水强度',
      attribution: 'GPM IMERG',
      dotColor: '#7bd100',
      barClass: 'precip',
      tickLabels: ['0.1', '1', '5', '10', '≥50'],
      unit: 'mm/hr',
      note: `${precipNote || '全球降水强度（约 3 小时延迟）'}；透明 = 该时段无降水。`,
    });
  }
  for (const item of catalog) {
    const st = catalogStates[item.id];
    if (!st?.on) continue;
    const scale = getScale(item.legend ?? item.fieldVar ?? null);
    const mid = scale ? scale.stops[Math.floor(scale.stops.length / 2)].color : '#9fc0d6';
    // 分层设色 → 图例切成离散色块（与地图色带同源）；其余三档用连续色阶
    const layered =
      item.type === 'field' && scale && fieldMode === 'layered'
        ? layeredLegend(scale, contourIntervalFor(String(item.fieldVar ?? '')))
        : null;
    legendEntries.push({
      key: item.id,
      title: item.name,
      attribution: item.attribution,
      dotColor: mid,
      unit: item.unit || scale?.unit,
      gradient: layered ? layered.gradient : scale ? scaleCssGradient(scale) : undefined,
      ticks: layered ? layered.ticks : scale ? scaleTicks(scale) : undefined,
      note:
        item.type === 'field'
          ? [
              fieldRenderNote({ var: String(item.fieldVar ?? ''), unit: item.unit ?? '' }, fieldMode),
              st.note,
            ]
              .filter(Boolean)
              .join(' ')
          : item.note,
      time: item.type === 'field' ? fmtFieldTime(st.time) : undefined,
    });
  }

  // 城市 · 北京：区县人口分层设色（6 级离散色块，与地图同源）
  if (cityStates['districts-population']?.on) {
    const item = cityCatalog.find((x) => x.id === 'districts-population');
    legendEntries.push({
      key: 'city-beijing-population',
      title: item?.name || '常住人口（分级）',
      attribution: item?.attribution,
      dotColor: POP_CLASSES[3].color,
      gradient: popLegendGradient(),
      ticks: popLegendTicks(),
      unit: '万人',
      note: item?.note || '按区统计的常住人口，6 级分层设色。',
    });
  }

  if (fatal) {
    return <ErrorPage {...fatal} />;
  }

  return (
    <div className="app">
      <div className="stage" ref={stageRef} />

      <TopBar
        onLocate={locate}
        onToggleLayers={() => setPanelOpen((v) => !v)}
        layersOpen={panelOpen}
        onScreenshot={() => void screenshot()}
        onHome={() => {
          globeRef.current?.flyHome();
          globeRef.current?.clearMarker();
          setTarget(null);
          setPlace(null);
          setActiveCity(undefined);
        }}
      />

      <CityBar active={activeCity} onPick={onCity} />

      <LayerPanel
        open={panelOpen}
        onClose={() => setPanelOpen(false)}
        basemaps={basemaps}
        basemapId={basemapId}
        onBasemap={onChangeBasemap}
        layers={layers}
        onToggle={(k, v) => void onToggleLayer(k, v)}
        three={three}
        threeBusy={threeBusy}
        threeAvail={threeAvail}
        onToggle3D={(k, v) => void onToggle3D(k, v)}
        catalog={catalog}
        catalogLoading={catalogLoading}
        catalogError={catalogError}
        onReloadCatalog={() => void loadCatalog()}
        catalogStates={catalogStates}
        onCatalogToggle={(item, on) => void onCatalogToggle(item, on)}
        fieldMode={fieldMode}
        fieldModePinned={fieldModePinned}
        openFieldCount={openFieldCount}
        onFieldMode={onFieldMode}
        onFieldModeAuto={onFieldModeAuto}
        info={{ satelliteDate, radarFrames: radar?.frames.length }}
        onLocate={(lon, lat, label) => locate(lon, lat, label, 60000)}
        markers={markers}
        markersVisible={markersVisible}
        onToggleMarkers={toggleMarkersVisible}
        onLocateMarker={locateMarker}
        onDeleteMarker={deleteMarker}
        onExportMarkers={exportMarkers}
        cityName={CITY_NAME}
        city={cityCatalog}
        cityLoading={cityLoading}
        cityError={cityError}
        onReloadCity={() => void loadCityCatalog()}
        cityStates={cityStates}
        onCityToggle={(item, on) => void onCityToggle(item, on)}
      />

      <WeatherPanel
        target={target}
        onClose={() => {
          setTarget(null);
          setPlace(null);
        }}
        onDataTs={setDataTs}
        place={place}
        placeLoading={placeLoading}
        saved={!!target && markers.some((m) => isSameSpot(m, target))}
        onSave={saveCurrentMarker}
      />

      {layers.radar && (
        <RadarBar
          frames={radar?.frames ?? []}
          index={radarIdx}
          playing={radarPlaying}
          loading={radarLoading}
          error={radarErr}
          onTogglePlay={() => setRadarPlaying((p) => !p)}
          onSeek={(i) => {
            setRadarIdx(i);
            setRadarPlaying(false);
          }}
          onClose={() => void onToggleLayer('radar', false)}
          onRetry={() => void ensureRadar()}
        />
      )}

      {/* 天气详情面板占了右侧/底部抽屉，图例让位，避免互相压盖 */}
      {!target && <MapLegend entries={legendEntries} raised={layers.radar} />}

      {!ready && (
        <div className="loading-hint">
          <span className="spin" /> 正在初始化地球引擎…
        </div>
      )}

      {slowHint && (
        <div className="slow-hint" role="status">
          渲染较慢，建议在支持 GPU 的浏览器打开
        </div>
      )}

      <StatusBar
        lon={cam.lon}
        lat={cam.lat}
        height={cam.height}
        dataTs={dataTs}
        attribution={basemaps.find((b) => b.id === basemapId)?.attribution || 'Esri · OpenStreetMap'}
        hint="单击地球查询天气并标记地点"
      />

      {pointTip && (
        <div
          className="point-tip glass"
          style={{ left: `${pointTip.x}px`, top: `${pointTip.y}px` }}
          role="status"
        >
          <strong>{pointTip.name}</strong>
          <span>{pointTip.kind}</span>
        </div>
      )}

      {toast && (
        <div className={`toast ${toast.kind}`} key={toast.id} role="status">
          {toast.msg}
        </div>
      )}
    </div>
  );
}
