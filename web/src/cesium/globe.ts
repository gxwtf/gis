import 'cesium/Build/Cesium/Widgets/widgets.css';
import type * as CesiumT from 'cesium';
import type {
  BasemapDesc,
  FieldData,
  LayerCatalogItem,
  PrecipData,
  RadarData,
  SatelliteData,
} from '../lib/types';
import { BUILTIN_BASEMAPS, HOME_VIEW } from '../lib/constants';
import { getBorders } from '../lib/api';
import { CityLayers, type CityPickHit } from './city';
import { fieldSignature, getFieldRenderMode, renderFieldByMode } from '../lib/field';

export { BUILTIN_BASEMAPS, HOME_VIEW };

type CesiumNS = typeof import('cesium');

export interface CameraState {
  lon: number;
  lat: number;
  height: number;
  heading: number;
}

export interface GlobeCallbacks {
  onPick?: (lat: number, lon: number) => void;
  /** 点中城市点图层（地铁站/医院/高校）：只弹名称气泡，不再触发天气查询 */
  onCityPoint?: (hit: CityPickHit & { x: number; y: number }) => void;
  onCamera?: (state: CameraState) => void;
  onFirstFrame?: () => void;
  /** 底图瓦片失败累计次数（已在内部按 5 次阈值节流） */
  onTileError?: (count: number) => void;
}

/** 契约 v1.1 C/D：由 /api/config + /api/ion-token 决定的运行参数 */
export interface GlobeOptions {
  /** Cesium Ion token（来自 /api/ion-token，绝不硬编码） */
  ionToken?: string;
  terrainEnabled?: boolean;
  buildingsEnabled?: boolean;
}

/** 初始化期致命错误：App 用它切换到整页错误页 */
export class GlobeInitError extends Error {
  code: 'WEBGL_UNAVAILABLE' | 'ENGINE_LOAD_FAILED' | 'VIEWER_FAILED';
  detail: string;
  constructor(code: GlobeInitError['code'], message: string, detail = '') {
    super(message);
    this.name = 'GlobeInitError';
    this.code = code;
    this.detail = detail;
  }
}

const LABEL_URL =
  'https://services.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}';

/** 底图瓦片失败达到该次数即提示用户 */
const TILE_ERROR_THRESHOLD = 5;

/**
 * 等高线叠加层的显示高度阈值：相机高度低于该值（城市/街道级）时，
 * Esri 地形底图本身已有更精细的等高线，隐藏 DEM 叠加层避免重复与锯齿。
 */
const CONTOUR_OVERLAY_MIN_HEIGHT = 45000;

/**
 * 渲染画质档（v1.8）。
 *
 * 背景：CesiumGS/cesium#12936 —— 部分手机 GPU 在**远景**（地球缩到足够小）时
 * 影像瓦片整块不渲染，地球变全黑，放大后恢复；官方 Sandcastle 同样复现，
 * 属 Cesium 上游缺陷（同类：Adreno 结构体精度问题 #10442）。已知规避是
 * 关掉地面大气，部分机型还要连天空大气与雾一起关；另外 Cesium 默认开 4× MSAA，
 * 高 DPR 手机上收益很低，弱 GPU 上反而容易整帧失败。
 *
 * 用 URL 覆盖可免发版排障：?gl=low / ?gl=mid / ?gl=full
 */
export type GlobeQuality = 'low' | 'mid' | 'full';

export function detectQuality(): GlobeQuality {
  let forced: string | null = null;
  try {
    forced = new URLSearchParams(window.location.search).get('gl');
  } catch {
    /* 极端环境拿不到 location.search：按设备判定 */
  }
  if (forced === 'low' || forced === 'mid' || forced === 'full') return forced;

  const ua = navigator.userAgent || '';
  if (/Android|iPhone|iPad|iPod|Mobile|HarmonyOS/i.test(ua)) return 'low';
  // iPad 桌面模式 / 折叠屏：UA 不带 Mobile，但多点触控且窄边
  if ((navigator.maxTouchPoints ?? 0) > 1 && Math.min(screen.width, screen.height) <= 900) return 'low';
  return 'full';
}

/** 按档位设置大气/雾/MSAA；返回生效值，便于日志与自检 */
export function applyQuality(scene: CesiumT.Scene, q: GlobeQuality) {
  const full = q === 'full';
  const mid = q === 'mid';
  scene.globe.showGroundAtmosphere = full;
  if (scene.skyAtmosphere) scene.skyAtmosphere.show = full || mid;
  scene.fog.enabled = full;
  scene.msaaSamples = full ? 4 : 1;
  return {
    quality: q,
    groundAtmosphere: scene.globe.showGroundAtmosphere,
    skyAtmosphere: scene.skyAtmosphere ? scene.skyAtmosphere.show : false,
    fog: scene.fog.enabled,
    msaa: scene.msaaSamples,
  };
}

/** WebGL 能力探测：拿不到上下文就没必要构造 Viewer（否则必然黑屏） */
function probeWebGL(): boolean {
  try {
    const canvas = document.createElement('canvas');
    const gl =
      (canvas.getContext('webgl2') as WebGL2RenderingContext | null) ||
      (canvas.getContext('webgl') as WebGLRenderingContext | null) ||
      (canvas.getContext('experimental-webgl') as WebGLRenderingContext | null);
    if (!gl) return false;
    // 立即释放探针上下文，避免占用 iOS 有限的 WebGL context 配额
    const lose = (gl as WebGLRenderingContext).getExtension('WEBGL_lose_context');
    lose?.loseContext();
    return true;
  } catch {
    return false;
  }
}

export class GlobeController {
  readonly C: CesiumNS;
  readonly viewer: CesiumT.Viewer;
  /** 城市数据包图层（契约 v1.4）：Polyline/PointPrimitive 集合，开关只切 show */
  readonly city: CityLayers;
  basemaps: BasemapDesc[] = BUILTIN_BASEMAPS;
  labelsDef: BasemapDesc | null = null;
  basemapId = 'esri-imagery';
  attributionText = '';
  /** 生效的渲染画质档（见 detectQuality 的注释） */
  quality: GlobeQuality = 'full';
  /** 能力（由 token + 后端 config 决定）：false 时面板开关置灰 */
  terrainAvailable = false;
  buildingsAvailable = false;
  /** 当前状态（默认全关，由面板/本地偏好打开） */
  terrainOn = false;
  buildingsOn = false;
  /** 3D 建筑加载态 / 结果（v1.3 OSM Buildings） */
  private buildingsWanted = false;
  private buildingsLoading: Promise<CesiumT.Cesium3DTileset> | null = null;
  private buildingsPrimitive: CesiumT.Cesium3DTileset | null = null;

  private cb: GlobeCallbacks;
  private baseLayer: CesiumT.ImageryLayer | null = null;
  private contourLayer: CesiumT.ImageryLayer | null = null;
  private contourOn = false;
  private labelLayer: CesiumT.ImageryLayer | null = null;
  private satLayer: CesiumT.ImageryLayer | null = null;
  private precipLayer: CesiumT.ImageryLayer | null = null;
  private radarLayers = new Map<number, CesiumT.ImageryLayer>();
  /** 契约 v1.3：目录 GIBS 瓦片层（按图层 id 复用，切开关不重建） */
  private gibsLayers = new Map<string, CesiumT.ImageryLayer>();
  /** 契约 v1.3：field 单张贴图（按图层 id，签名相同则直接复用） */
  /** 每个气象场图层都留一份原始数据 + 目录项：切渲染模式时要能原地重绘 */
  private fieldLayers = new Map<
    string,
    { layer: CesiumT.ImageryLayer; sig: string; item: LayerCatalogItem; data: FieldData }
  >();
  private radarData: RadarData | null = null;
  private radarIndex = -1;
  private borders: CesiumT.Entity[] = [];
  private bordersLoaded = false;
  private bordersLoading: Promise<void> | null = null;
  /** 当前选中位置的临时 pin（同一时刻只有一个，新的覆盖旧的） */
  private marker: CesiumT.Entity | null = null;
  /** 「我的标记」实体组：按 id 复用，切显示只改 entity.show，不反复 add/remove */
  private savedMarkers = new Map<
    string,
    { entity: CesiumT.Entity; name: string; lat: number; lon: number }
  >();
  private savedMarkersVisible = true;
  private handler: CesiumT.ScreenSpaceEventHandler | null = null;
  /** 触控板捏合（ctrl+wheel）的拦截器，destroy 时要摘掉 */
  private wheelPinch: ((e: WheelEvent) => void) | null = null;
  private lastCamEmit = 0;
  private firstFrame = false;
  private destroyed = false;
  private baseTileErrors = 0;
  private tileErrorNotified = false;
  private ion: GlobeOptions = {};

  private constructor(C: CesiumNS, el: HTMLElement, cb: GlobeCallbacks, opts: GlobeOptions = {}) {
    this.C = C;
    this.cb = cb;
    this.ion = opts;

    const viewer = new C.Viewer(el, {
      baseLayer: false,
      animation: false,
      timeline: false,
      baseLayerPicker: false,
      geocoder: false,
      homeButton: false,
      sceneModePicker: false,
      navigationHelpButton: false,
      fullscreenButton: false,
      infoBox: false,
      selectionIndicator: false,
      requestRenderMode: false,
      useBrowserRecommendedResolution: true,
      contextOptions: {
        webgl: { preserveDrawingBuffer: true, alpha: false, powerPreference: 'high-performance' },
      },
    });
    this.viewer = viewer;
    this.city = new CityLayers(C, viewer);
    (window as unknown as { __viewer?: unknown }).__viewer = viewer; // 调试用

    const scene = viewer.scene;
    scene.backgroundColor = C.Color.fromCssColorString('#03060c');
    scene.globe.baseColor = C.Color.fromCssColorString('#0a1526');
    // 手机默认 low 档：规避 CesiumJS#12936（远景瓦片不渲染→地球全黑，放大才恢复）
    this.quality = detectQuality();
    const applied = applyQuality(scene, this.quality);
    (window as unknown as { __gisQuality?: unknown }).__gisQuality = applied; // 线上排障用
    scene.highDynamicRange = false;
    scene.globe.depthTestAgainstTerrain = false;
    // 隐藏 Cesium 默认版权条，署名统一放到状态条
    const credits = viewer.cesiumWidget.creditContainer as HTMLElement;
    if (credits) credits.style.display = 'none';

    // 初始视角：中国全域
    viewer.camera.setView({
      destination: C.Cartesian3.fromDegrees(HOME_VIEW.lon, HOME_VIEW.lat, HOME_VIEW.height),
      orientation: { heading: 0, pitch: -C.Math.PI_OVER_TWO, roll: 0 },
    });

    this.setBasemap('esri-imagery');
    this.bindEvents();

    // 只登记 token / 能力，不再自动开地形和建筑（v1.5 改为运行时开关）
    this.setupIon();
  }

  /**
   * 创建地球。WebGL 不可用 / Viewer 构造失败 → 抛 GlobeInitError，
   * 由 App 渲染整页错误页，绝不留黑屏。
   */
  static async create(
    el: HTMLElement,
    cb: GlobeCallbacks = {},
    opts: GlobeOptions = {},
  ): Promise<GlobeController> {
    if (!probeWebGL()) {
      throw new GlobeInitError('WEBGL_UNAVAILABLE', '当前浏览器不支持 WebGL 硬件渲染');
    }
    let C: CesiumNS;
    try {
      C = await import('cesium');
    } catch (e) {
      throw new GlobeInitError(
        'ENGINE_LOAD_FAILED',
        '地球引擎加载失败，请检查网络后重试',
        String((e as Error)?.message || e),
      );
    }
    try {
      return new GlobeController(C, el, cb, opts);
    } catch (e) {
      throw new GlobeInitError(
        'VIEWER_FAILED',
        '地球渲染器初始化失败',
        String((e as Error)?.stack || (e as Error)?.message || e),
      );
    }
  }

  /**
   * 只做能力登记：设置 Ion token，并根据「token 是否存在 + 后端 config」决定
   * 两个三维开关是否可用。**不**自动打开地形/建筑（v1.5 起由用户控制）。
   */
  private setupIon() {
    // token 只来自 /api/ion-token（或调试时手动挂到 window），绝不硬编码
    const token = (this.ion.ionToken || window.__ION_TOKEN__ || '').trim();
    if (!token) return; // 无 token：两个开关都置灰
    window.__ION_TOKEN__ = token;
    this.C.Ion.defaultAccessToken = token;
    this.terrainAvailable = this.ion.terrainEnabled === true;
    this.buildingsAvailable = this.ion.buildingsEnabled === true;
  }

  /**
   * 地形起伏开关。只替换 terrainProvider，**不重建 Viewer、不重置相机**。
   * 关：回到椭球；开：Cesium World Terrain。失败向上抛，由面板弹回开关。
   */
  async setTerrain(on: boolean): Promise<void> {
    if (on && !this.terrainAvailable) throw new Error('未配置 Cesium Ion token');
    if (this.destroyed) return;
    if (!on) {
      this.viewer.terrainProvider = new this.C.EllipsoidTerrainProvider();
      this.viewer.scene.globe.depthTestAgainstTerrain = false;
      this.terrainOn = false;
      return;
    }
    if (this.terrainOn) return;
    const terrain = await this.C.createWorldTerrainAsync();
    if (this.destroyed) return;
    this.viewer.terrainProvider = terrain;
    this.viewer.scene.globe.depthTestAgainstTerrain = true;
    this.terrainOn = true;
  }

  /**
   * 3D 建筑开关。懒加载 OSM Buildings，primitive 保存引用：
   * 关 = 从 scene.primitives 移除并销毁；再开重新创建（避免复用已销毁对象）。
   * 只在城市级（相机高度 < 30km）有意义。
   */
  async setBuildings(on: boolean): Promise<void> {
    if (on && !this.buildingsAvailable) throw new Error('未配置 Cesium Ion token');
    this.buildingsWanted = on;
    if (this.destroyed) return;

    if (!on) {
      const prim = this.buildingsPrimitive;
      this.buildingsPrimitive = null;
      this.buildingsLoading = null;
      this.buildingsOn = false;
      if (prim) this.viewer.scene.primitives.remove(prim);
      return;
    }
    if (this.buildingsPrimitive) {
      this.buildingsOn = true;
      return;
    }
    if (!this.buildingsLoading) {
      this.buildingsLoading = this.C.createOsmBuildingsAsync().catch((e: unknown) => {
        this.buildingsLoading = null;
        throw e;
      });
    }
    const tileset = await this.buildingsLoading;
    if (this.destroyed || !this.buildingsWanted) return; // 加载期间被关掉
    if (!this.buildingsPrimitive) {
      this.buildingsPrimitive = this.viewer.scene.primitives.add(tileset);
    }
    this.buildingsOn = true;
  }

  private bindEvents() {
    const C = this.C;
    const handler = new C.ScreenSpaceEventHandler(this.viewer.scene.canvas);
    handler.setInputAction((e: CesiumT.ScreenSpaceEventHandler.PositionedEvent) => {
      const scene = this.viewer.scene;
      // 城市点图层优先：命中小圆点就只出示名称气泡，不打开天气面板
      const hit = this.city.pick(e.position);
      if (hit) {
        const rect = this.viewer.scene.canvas.getBoundingClientRect();
        this.cb.onCityPoint?.({ ...hit, x: rect.left + e.position.x, y: rect.top + e.position.y });
        return;
      }
      const ray = this.viewer.camera.getPickRay(e.position);
      const pos = ray ? scene.globe.pick(ray, scene) : undefined;
      if (!pos) return;
      const carto = C.Cartographic.fromCartesian(pos);
      const lat = C.Math.toDegrees(carto.latitude);
      const lon = C.Math.toDegrees(carto.longitude);
      this.cb.onPick?.(lat, lon);
    }, C.ScreenSpaceEventType.LEFT_CLICK);
    this.handler = handler;

    this.viewer.scene.postRender.addEventListener(() => {
      if (!this.firstFrame) {
        this.firstFrame = true;
        this.cb.onFirstFrame?.();
      }
      const now = performance.now();
      if (now - this.lastCamEmit > 180) {
        this.lastCamEmit = now;
        this.cb.onCamera?.(this.getCameraState());
        this.updateContourVisibility();
      }
    });

    this.bindTrackpadPinch();
  }

  /**
   * 触控板捏合缩放（v1.8）。
   *
   * 浏览器把触控板 pinch 合成为 `wheel + ctrlKey`（Chrome/Edge/Firefox 都如此）。
   * Cesium 的 handleWheel 会先按修饰键查动作表：getInputAction(WHEEL, [CTRL])；
   * 而相机控制器只注册了**无修饰键**的 WHEEL，于是 ctrl+wheel 查不到动作 →
   * 地球不动、事件继续冒泡，浏览器就把整页缩放掉了。
   * 这正是「电脑端触控板捏合不能缩放地图、只会缩放网页」的原因。
   *
   * 修法：截获 ctrl+wheel，去掉 ctrlKey 后原样重投给 canvas，交给 Cesium 自己的
   * 缩放逻辑处理（手感与滚轮滚轮完全一致），同时 preventDefault 掉浏览器缩放。
   * 只挂在 canvas 上，所以指针在面板上时浏览器缩放照常可用。
   */
  private bindTrackpadPinch() {
    const canvas = this.viewer.scene.canvas;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey || e.deltaY === 0) return;
      e.preventDefault();
      canvas.dispatchEvent(
        new WheelEvent('wheel', {
          deltaX: e.deltaX,
          deltaY: e.deltaY,
          deltaMode: e.deltaMode,
          clientX: e.clientX,
          clientY: e.clientY,
          bubbles: true,
          cancelable: true,
          ctrlKey: false,
        }),
      );
    };
    canvas.addEventListener('wheel', onWheel, { passive: false });
    this.wheelPinch = onWheel;
  }

  getCameraState(): CameraState {
    const C = this.C;
    const carto = this.viewer.camera.positionCartographic;
    return {
      lon: C.Math.toDegrees(carto.longitude),
      lat: C.Math.toDegrees(carto.latitude),
      height: carto.height,
      heading: C.Math.toDegrees(this.viewer.camera.heading),
    };
  }

  /** 底图清单：优先使用后端 /api/basemaps，形状不变 */
  setBasemapList(list: BasemapDesc[]) {
    if (!Array.isArray(list) || !list.length) return;
    const isOverlay = (b: BasemapDesc) => /label|annot|注记/i.test(`${b.id} ${b.name}`);
    const overlays = list.filter(isOverlay);
    const bases = list.filter((b) => !isOverlay(b));
    this.labelsDef = overlays[0] ?? null;
    if (!bases.length) return;
    this.basemaps = bases;
    if (!bases.some((b) => b.id === this.basemapId)) this.setBasemap(bases[0].id);
  }

  setBasemap(id: string) {
    const C = this.C;
    const def = this.basemaps.find((b) => b.id === id) ?? this.basemaps[0];
    this.basemapId = def.id;
    this.attributionText = def.attribution || '';
    const provider = new C.UrlTemplateImageryProvider({
      url: def.url,
      maximumLevel: def.maxLevel ?? 19,
      minimumLevel: 0,
      credit: def.attribution,
    });
    this.watchTileErrors(provider);
    if (this.baseLayer) {
      this.viewer.imageryLayers.remove(this.baseLayer, true);
      this.baseLayer = null;
    }
    this.baseLayer = this.viewer.imageryLayers.addImageryProvider(provider, 0);
    // 「等高线地形图」：大尺度下底图没有等高线，叠加服务器实时渲染的全球 DEM 等高线
    this.setContourOverlay(def.id === 'opentopomap');
    this.restack();
  }

  /** 全球 DEM 等高线叠加层（由服务端 /api/contours 实时渲染） */
  private setContourOverlay(on: boolean) {
    this.contourOn = on;
    if (on && !this.contourLayer) {
      const C = this.C;
      const provider = new C.UrlTemplateImageryProvider({
        url: `${import.meta.env.BASE_URL}api/contours/{z}/{x}/{y}.png`,
        maximumLevel: 11,
        minimumLevel: 0,
        credit: 'GMT SRTM15+ 等高线',
        enablePickFeatures: false,
      });
      this.contourLayer = this.viewer.imageryLayers.addImageryProvider(provider);
      this.contourLayer.alpha = 0.9;
    }
    if (this.contourLayer) {
      this.contourLayer.show = on && this.shouldShowContourOverlay();
    }
    this.restack();
  }

  private shouldShowContourOverlay() {
    return this.viewer.camera.positionCartographic.height > CONTOUR_OVERLAY_MIN_HEIGHT;
  }

  private updateContourVisibility() {
    if (!this.contourLayer || !this.contourOn) return;
    const show = this.shouldShowContourOverlay();
    if (this.contourLayer.show !== show) this.contourLayer.show = show;
  }

  /**
   * 契约 v1.1 E-2：底图瓦片失败累计 ≥5 次 → 回调一次 Toast。
   * 只统计首次失败（timesRetried===0），避免单个瓦片重试把计数打满；
   * 切换底图时重置计数。
   */
  private watchTileErrors(provider: CesiumT.UrlTemplateImageryProvider) {
    this.baseTileErrors = 0;
    this.tileErrorNotified = false;
    provider.errorEvent.addEventListener((err: CesiumT.TileProviderError) => {
      if (this.destroyed) return;
      if ((err?.timesRetried ?? 0) > 0) return;
      this.baseTileErrors += 1;
      if (this.baseTileErrors >= TILE_ERROR_THRESHOLD && !this.tileErrorNotified) {
        this.tileErrorNotified = true;
        this.cb.onTileError?.(this.baseTileErrors);
      }
    });
  }

  /** 中文/混合地名注记叠加层（Esri Reference） */
  setLabels(on: boolean) {
    const C = this.C;
    if (on && !this.labelLayer) {
      const provider = new C.UrlTemplateImageryProvider({
        url: this.labelsDef?.url || LABEL_URL,
        maximumLevel: this.labelsDef?.maxLevel ?? 16,
        minimumLevel: 0,
        credit: this.labelsDef?.attribution || 'Esri',
      });
      this.labelLayer = this.viewer.imageryLayers.addImageryProvider(provider);
    }
    if (this.labelLayer) this.labelLayer.show = on;
    this.restack();
  }

  /** 卫星云图（GIBS 模板，透明 0.7） */
  setSatellite(data: SatelliteData | null, on: boolean) {
    const C = this.C;
    if (on && data && !this.satLayer) {
      const url = data.template.replace('{date}', data.date);
      const provider = new C.UrlTemplateImageryProvider({
        url,
        maximumLevel: data.maxLevel ?? 9,
        minimumLevel: 0,
        credit: data.attribution || 'NASA GIBS',
      });
      this.satLayer = this.viewer.imageryLayers.addImageryProvider(provider);
      this.satLayer.alpha = 0.7;
    }
    if (this.satLayer) this.satLayer.show = on;
    this.restack();
  }

  hasSatellite() {
    return !!this.satLayer;
  }

  /**
   * 降水强度（契约 v1.2，GIBS / GPM IMERG）。
   * 瓦片透明区是真 alpha=0（无降水），alpha 0.75 只让雨区半透明，不会盖死地球。
   * 放在底图正上方、注记与雷达之下，避免遮住其它信息。
   */
  setPrecip(data: PrecipData | null, on: boolean) {
    const C = this.C;
    if (on && data && !this.precipLayer) {
      const provider = new C.UrlTemplateImageryProvider({
        url: data.template,
        maximumLevel: data.maxLevel ?? 6,
        minimumLevel: 0,
        credit: data.attribution || 'NASA GIBS / GPM IMERG',
        enablePickFeatures: false,
      });
      this.precipLayer = this.viewer.imageryLayers.addImageryProvider(provider, 1);
      this.precipLayer.alpha = 0.75;
    }
    if (this.precipLayer) this.precipLayer.show = on;
    this.restack();
  }

  hasPrecip() {
    return !!this.precipLayer;
  }

  /** 雷达元数据 + 预建各帧图层（懒加载，切换不闪） */
  setRadar(data: RadarData | null) {
    const C = this.C;
    this.radarData = data;
    for (const layer of this.radarLayers.values()) this.viewer.imageryLayers.remove(layer, true);
    this.radarLayers.clear();
    this.radarIndex = -1;
    if (!data || !data.frames?.length) {
      this.restack();
      return;
    }

    // 只预建可见性切换用的空图层：先建 provider，避免换帧时重建瓦片缓存
    data.frames.forEach((frame, i) => {
      try {
        const provider = new C.UrlTemplateImageryProvider({
          url: `${data.host}${frame.path}/256/{z}/{x}/{y}/4/1_1.png`,
          maximumLevel: 12,
          minimumLevel: 0,
          tileWidth: 256,
          tileHeight: 256,
          credit: data.attribution || 'RainViewer',
        });
        const layer = this.viewer.imageryLayers.addImageryProvider(provider);
        layer.alpha = 0.75;
        layer.show = false;
        this.radarLayers.set(i, layer);
      } catch {
        /* 单帧失败不影响整体 */
      }
    });
    this.restack();
  }

  showRadarFrame(index: number) {
    if (!this.radarLayers.size) return;
    if (this.radarIndex === index) return;
    const prev = this.radarLayers.get(this.radarIndex);
    if (prev) prev.show = false;
    const next = this.radarLayers.get(index);
    if (next) next.show = true;
    this.radarIndex = index;
    // 帧切换只改可见性，叠放顺序没变，不需要 restack（播放时每秒会切一次）
  }

  setRadarVisible(on: boolean) {
    for (const layer of this.radarLayers.values()) layer.show = false;
    if (on && this.radarIndex >= 0) {
      const layer = this.radarLayers.get(this.radarIndex);
      if (layer) layer.show = true;
    }
    this.restack();
  }

  /**
   * 统一图层叠放顺序（从下到上）：
   * 底图 → 降水强度 → 卫星云图 → 实时气象场贴图 → 目录 GIBS 瓦片 → 地名注记 → 雷达回波。
   * 契约要求新增 GIBS「底图之上、雷达之下」，气象场贴图压在同组瓦片之上。
   */
  private restack() {
    const order: Array<CesiumT.ImageryLayer | null> = [
      this.baseLayer,
      this.contourLayer,
      this.precipLayer,
      this.satLayer,
    ];
    for (const entry of this.fieldLayers.values()) order.push(entry.layer);
    for (const layer of this.gibsLayers.values()) order.push(layer);
    order.push(this.labelLayer);
    for (const layer of this.radarLayers.values()) order.push(layer);

    const coll = this.viewer.imageryLayers;
    for (const layer of order) {
      if (layer && coll.contains(layer)) coll.raiseToTop(layer);
    }
  }

  /**
   * 契约 v1.3 I-2：目录里的 GIBS 瓦片图层。
   * 开关只切 show，不销毁 provider（再开无需重新拉瓦片）。
   */
  setGibsLayer(item: LayerCatalogItem, on: boolean): void {
    if (!item.template) throw new Error(`图层 ${item.name} 缺少瓦片模板`);
    let layer = this.gibsLayers.get(item.id);
    if (!layer && on) {
      const C = this.C;
      const provider = new C.UrlTemplateImageryProvider({
        url: item.template,
        maximumLevel: item.maxLevel ?? 6,
        minimumLevel: 0,
        credit: item.attribution,
        enablePickFeatures: false,
      });
      layer = this.viewer.imageryLayers.addImageryProvider(provider);
      layer.alpha = typeof item.opacity === 'number' ? item.opacity : 0.8;
      this.gibsLayers.set(item.id, layer);
    }
    if (layer) layer.show = on;
    this.restack();
  }

  /**
   * 契约 v1.3 I-2/I-3：实时气象场。
   * canvas 自绘 → SingleTileImageryProvider 贴到 bbox rectangle；
   * 单张贴图不随缩放重建（缩放时由 Cesium 拉伸），同一份数据直接复用图层。
   */
  async setFieldLayer(item: LayerCatalogItem, data: FieldData | null, on: boolean): Promise<void> {
    const prev = this.fieldLayers.get(item.id);
    if (!on) {
      if (prev) prev.layer.show = false;
      this.restack();
      return;
    }
    if (!data) throw new Error('缺少气象场数据');

    // 模式进 sig：切档后同一份数据的 sig 变化 → 自然重绘（不用重新开关图层）
    const mode = getFieldRenderMode();
    const sig = `${mode}|${fieldSignature(data, item.legend)}`;
    if (prev && prev.sig === sig) {
      prev.layer.show = true;
      prev.item = item;
      prev.data = data;
      this.restack();
      return;
    }

    const C = this.C;
    // v1.7 四档：layered 分层设色 / contour 等值线（淡渐变）/ lines 纯线 / fill 渐变色斑
    const url = renderFieldByMode(data, mode, { legendId: item.legend }).dataUrl;
    const [lon1, lat1, lon2, lat2] = data.bbox;
    const rectangle = C.Rectangle.fromDegrees(lon1, lat1, lon2, lat2);
    const provider = await C.SingleTileImageryProvider.fromUrl(url, {
      rectangle,
      credit: data.source || item.attribution,
    });
    if (this.destroyed) return;

    const layer = this.viewer.imageryLayers.addImageryProvider(provider);
    layer.alpha = typeof item.opacity === 'number' ? item.opacity : 0.9;
    // 先挂新的再摘旧的，避免闪烁
    if (prev) this.viewer.imageryLayers.remove(prev.layer, true);
    this.fieldLayers.set(item.id, { layer, sig, item, data });
    this.restack();
  }

  /**
   * v1.7：渲染模式切换后，把所有已打开的 field 图层原地重绘。
   * sig 里带模式 → setFieldLayer 会走完整渲染分支（不重新请求数据）。
   */
  async rerenderFieldLayers(): Promise<void> {
    const entries = [...this.fieldLayers.values()].filter((e) => e.layer.show);
    for (const e of entries) {
      try {
        await this.setFieldLayer(e.item, e.data, true);
      } catch (err) {
        console.warn('[field] 重绘失败，保留旧贴图', err);
      }
    }
  }

  /** 当前打开的 field 图层数（自动降级判定用，以真实图层为准） */
  get openFieldCount(): number {
    let n = 0;
    for (const e of this.fieldLayers.values()) if (e.layer.show) n += 1;
    return n;
  }

  /** 行政边界（走 /api/borders，契约 v1.1 B；失败静默，不影响地球） */
  async setBorders(on: boolean): Promise<boolean> {
    if (!on) {
      for (const e of this.borders) this.viewer.entities.remove(e);
      this.borders = [];
      this.bordersLoaded = false;
      this.bordersLoading = null;
      return true;
    }
    if (this.borders.length) return true;
    if (!this.bordersLoading) {
      this.bordersLoading = this.loadBorders().catch((e) => {
        // 静默降级：清掉加载态，下次开关可重试
        this.bordersLoaded = false;
        this.bordersLoading = null;
        console.warn('[borders] 加载失败，已跳过', e);
      });
    }
    await this.bordersLoading;
    return this.borders.length > 0;
  }

  private async loadBorders() {
    const C = this.C;
    const geo = await getBorders('country');
    const material = C.Color.WHITE.withAlpha(0.62);
    for (const f of geo.features ?? []) {
      if (!f.geometry) continue;
      const name = f.properties?.name ?? '';
      const polys =
        f.geometry.type === 'Polygon' ? [f.geometry.coordinates] : f.geometry.coordinates;
      for (const poly of polys as number[][][][]) {
        const ring = poly?.[0];
        if (!ring || ring.length < 4) continue;
        const flat: number[] = [];
        for (const pt of ring) {
          flat.push(pt[0], pt[1]);
        }
        const positions = C.Cartesian3.fromDegreesArray(flat);
        const entity = this.viewer.entities.add({
          name,
          polyline: {
            positions,
            width: 1.2,
            material,
            clampToGround: true,
          },
        });
        this.borders.push(entity);
      }
    }
    this.bordersLoaded = true;
  }

  /**
   * 落一个标记点（临时选中 pin）。
   * 位置贴合地表：点与标签都 CLAMP_TO_GROUND；重复调用复用同一实体，只改位置/文字，
   * 这样逆地理结果回来补地名时不会闪一下。
   */
  setMarker(lon: number, lat: number, label?: string) {
    const C = this.C;
    const position = C.Cartesian3.fromDegrees(lon, lat);
    const text = label && label.trim() ? label.trim() : '';

    if (this.marker) {
      this.marker.position = new C.ConstantPositionProperty(position);
      const lp = this.marker.label;
      if (lp) {
        lp.text = new C.ConstantProperty(text);
        lp.show = new C.ConstantProperty(!!text);
      }
      return;
    }

    this.marker = this.viewer.entities.add({
      position,
      point: {
        pixelSize: 11,
        color: C.Color.fromCssColorString('#35c3ff'),
        outlineColor: C.Color.WHITE,
        outlineWidth: 2,
        heightReference: C.HeightReference.CLAMP_TO_GROUND,
        disableDepthTestDistance: Number.POSITIVE_INFINITY,
      },
      label: {
        text,
        show: !!text,
        font: '600 13px -apple-system, "PingFang SC", sans-serif',
        fillColor: C.Color.WHITE,
        showBackground: true,
        backgroundColor: C.Color.fromCssColorString('#0b1b2e').withAlpha(0.82),
        backgroundPadding: new C.Cartesian2(8, 5),
        verticalOrigin: C.VerticalOrigin.BOTTOM,
        pixelOffset: new C.Cartesian2(0, -14),
        heightReference: C.HeightReference.CLAMP_TO_GROUND,
        disableDepthTestDistance: Number.POSITIVE_INFINITY,
      },
    });
  }

  /** 只更新 pin 的文字（地名后到时不重建实体，避免抖动） */
  setMarkerLabel(label?: string) {
    const text = label && label.trim() ? label.trim() : '';
    const lp = this.marker?.label;
    if (!lp) return;
    lp.text = new this.C.ConstantProperty(text);
    lp.show = new this.C.ConstantProperty(!!text);
  }

  clearMarker() {
    if (this.marker) this.viewer.entities.remove(this.marker);
    this.marker = null;
  }

  /**
   * 同步「我的标记」实体组。
   * - 新增 id → add；删除 id → remove；已存在 → 只改 show（或名称/坐标变了才重建）
   * - 数量由上层限制（200），这里不再截断
   */
  syncSavedMarkers(items: Array<{ id: string; name: string; lat: number; lon: number }>, visible = true) {
    const C = this.C;
    this.savedMarkersVisible = visible;
    const ids = new Set(items.map((i) => i.id));

    for (const [id, rec] of Array.from(this.savedMarkers.entries())) {
      if (ids.has(id)) continue;
      this.viewer.entities.remove(rec.entity);
      this.savedMarkers.delete(id);
    }

    for (const it of items) {
      const rec = this.savedMarkers.get(it.id);
      if (rec && rec.name === it.name && rec.lat === it.lat && rec.lon === it.lon) {
        rec.entity.show = visible;
        continue;
      }
      if (rec) {
        this.viewer.entities.remove(rec.entity);
        this.savedMarkers.delete(it.id);
      }
      const entity = this.viewer.entities.add({
        position: C.Cartesian3.fromDegrees(it.lon, it.lat),
        show: visible,
        point: {
          pixelSize: 9,
          color: C.Color.fromCssColorString('#ffd166'),
          outlineColor: C.Color.fromCssColorString('#0b1b2e'),
          outlineWidth: 1.5,
          heightReference: C.HeightReference.CLAMP_TO_GROUND,
          disableDepthTestDistance: Number.POSITIVE_INFINITY,
        },
        label: {
          text: it.name,
          font: '12px -apple-system, "PingFang SC", sans-serif',
          fillColor: C.Color.WHITE,
          showBackground: true,
          backgroundColor: C.Color.fromCssColorString('#0b1b2e').withAlpha(0.6),
          backgroundPadding: new C.Cartesian2(6, 4),
          verticalOrigin: C.VerticalOrigin.BOTTOM,
          pixelOffset: new C.Cartesian2(0, -12),
          heightReference: C.HeightReference.CLAMP_TO_GROUND,
          disableDepthTestDistance: Number.POSITIVE_INFINITY,
        },
      });
      this.savedMarkers.set(it.id, { entity, name: it.name, lat: it.lat, lon: it.lon });
    }
  }

  /** 分组开关：只切 show，不动实体 */
  setSavedMarkersVisible(visible: boolean) {
    this.savedMarkersVisible = visible;
    for (const rec of this.savedMarkers.values()) rec.entity.show = visible;
  }

  getSavedMarkerCount() {
    return this.savedMarkers.size;
  }

  flyTo(lon: number, lat: number, height = 120000, duration = 2.2) {
    const C = this.C;
    this.viewer.camera.flyTo({
      destination: C.Cartesian3.fromDegrees(lon, lat, height),
      orientation: { heading: 0, pitch: -C.Math.PI_OVER_TWO, roll: 0 },
      duration,
    });
  }

  flyHome() {
    this.flyTo(HOME_VIEW.lon, HOME_VIEW.lat, HOME_VIEW.height, 2.0);
  }

  /** canvas → PNG（带右下角水印），返回 dataURL */
  captureScreenshot(): string {
    const src = this.viewer.scene.canvas;
    this.viewer.render();
    const out = document.createElement('canvas');
    out.width = src.width;
    out.height = src.height;
    const ctx = out.getContext('2d');
    if (!ctx) throw new Error('无法创建绘图上下文');
    ctx.drawImage(src, 0, 0);

    const fs = Math.max(15, Math.round(out.width / 46));
    const pad = Math.round(fs * 1.2);
    const text = '广学 GIS · gxwtf.cn';
    ctx.font = `600 ${fs}px -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif`;
    const w = ctx.measureText(text).width;
    const x = out.width - w - pad;
    const y = out.height - pad;
    ctx.shadowColor = 'rgba(0,0,0,.75)';
    ctx.shadowBlur = fs * 0.7;
    ctx.fillStyle = 'rgba(255,255,255,.94)';
    ctx.textBaseline = 'alphabetic';
    ctx.fillText(text, x, y);
    // 小圆点装饰
    ctx.beginPath();
    ctx.arc(x - fs * 0.85, y - fs * 0.32, fs * 0.22, 0, Math.PI * 2);
    ctx.fillStyle = '#35c3ff';
    ctx.fill();
    ctx.shadowBlur = 0;
    return out.toDataURL('image/png');
  }

  destroy() {
    this.destroyed = true;
    try {
      this.city.destroy();
      if (this.wheelPinch) {
        this.viewer.scene.canvas.removeEventListener('wheel', this.wheelPinch);
        this.wheelPinch = null;
      }
      this.handler?.destroy();
      this.viewer.destroy();
    } catch {
      /* ignore */
    }
  }
}
