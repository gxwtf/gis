# 广学 GIS · Web 前端

Vite 6 + React 19 + TypeScript + CesiumJS 的 3D 地球 / 气象图层应用。纯静态产物，nginx 直接托管。

## 快速开始

```bash
pnpm install
pnpm dev            # 本地开发（默认 /api 由 dev server 代理或后端同源提供）
pnpm typecheck      # 类型检查（0 error）
pnpm build          # 产物输出 dist/
```

构建基路径可配（默认 `/`，子路径部署时）：

```bash
GIS_BASE=/gis/ pnpm build       # 资源引用 /gis/assets/...  CESIUM_BASE_URL=/gis/cesium/
```

## 构建做了什么

1. `vite build`：Cesium 用动态 `import('cesium')`，主包 ~28 KB，Cesium 单独成 5 MB chunk（gzip 1.38 MB），首屏先出 loading。
2. 插件 `gx-cesium-assets`（`vite.config.ts`）：把 `node_modules/cesium/Build/Cesium/{Assets,ThirdParty,Widgets,Workers}` 拷到 `dist/cesium/`。
3. `index.html` 里 `window.CESIUM_BASE_URL = '%BASE_URL%cesium/'`（由 Vite 注入 base）。

## 目录

```
web/
├── index.html              # 入口 + 启动动画 + CESIUM_BASE_URL
├── vite.config.ts          # base 可配 + Cesium 静态资源拷贝插件
├── src/
│   ├── main.tsx            # 挂载 + 样式引入
│   ├── App.tsx             # 状态编排（图层/雷达/天气/截图）
│   ├── cesium/globe.ts     # GlobeController：Viewer、底图、叠加层、拾取、截图
│   ├── lib/                # api.ts（契约调用）、types.ts、format.ts、cities.ts、constants.ts
│   ├── components/         # TopBar / LayerPanel / RadarBar / WeatherPanel / HourlyChart / CityBar / StatusBar
│   ├── styles/             # base.css / panels.css / responsive.css
│   └── mock/               # VITE_MOCK=1 时的本地假数据
└── scripts/dev-proxy.py    # 联调用：静态托管 dist + /api 反代（非构建产物）
```

## 接口

全部使用相对路径 `${import.meta.env.BASE_URL}api/xxx`，不写死域名；响应按 `{ok,data,...}` 信封解包，错误抛 `ApiError`（UI 显示重试按钮）。

| 接口 | 用途 |
|---|---|
| `weather?lat&lon` | 点选/城市 → 实况 + 24h + 7 天 + 空气质量 |
| `radar` | 雷达帧元数据，瓦片模板 `{host}{path}/256/{z}/{x}/{y}/4/1_1.png` |
| `satellite` | GIBS 云图模板（`{date}` 已由后端替换，前端兼容再替换） |
| `precip` | GIBS IMERG 降水强度模板（`{z}/{y}/{x}`，maxLevel 6，约 3 小时延迟；图层 alpha 0.75） |
| `geocode?q&limit` | 地名搜索下拉 |
| `reverse?lat&lon` | 逆地理：坐标 → 中文地名；外国地点走国际数据源，长地址在面板内换行完整显示 |
| `climate?lat&lon` | 长期平均气候（1991–2020）：12 个月平均气温与月降水量，天气面板内图表 + 逐月明细 |
| `contours/{z}/{x}/{y}.png` | 服务器 DEM 实时渲染的全球等高线瓦片（选中「等高线地形图」底图时自动叠加） |
| `basemaps` | 底图清单（其中 `esri-labels` 被识别为「地名注记」叠加层，不进底图单选） |
| `reverse` / `geocode` | 外国地名自动译成简体中文（返回 `originalName/originalDisplayName/translated`，面板可看原文） |

## Mock

```bash
VITE_MOCK=1 pnpm build     # 或 pnpm dev 时带该环境变量
```

默认关闭，直连真实接口。mock 数据在 `src/mock/*.json`，仅在开关打开时动态 import，不进主包。

## 部署

```bash
pnpm install
pnpm build
# 将 dist/ 交由 nginx 等静态服务器托管；/api 反代到后端 127.0.0.1:3030
```

静态服务器需要为 `/cesium/` 下的 `.wasm`/`.json` 配置正确的 MIME、gzip 与长缓存（`dist/assets/*` 已带 hash）。
零停机更新可使用仓库根目录的 `scripts/deploy-web.sh`（支持 `ROOT` 环境变量指向 `web` 目录）。

## 备注

- `window.__ION_TOKEN__` 存在时才启用 Cesium World Terrain + OSM 3D 建筑，否则静默降级为椭球（无 token 不报错）。
- 控制台可用 `window.__viewer` 调试（GlobeController 内的 Viewer 实例）。
- **手机端渲染降级（v1.8，2026-12-01）**：CesiumJS 上游缺陷 [#12936](https://github.com/CesiumGS/cesium/issues/12936) 会让部分手机 GPU 在远景（地球缩到足够小）时整块影像不渲染、地球全黑，放大即恢复；官方 Sandcastle 同样复现（实测 Android Chrome + Cesium 1.147）。现在按设备判定画质档，手机默认 `low`：关地面大气 + 天空大气 + 雾，`scene.msaaSamples` 由默认 4 降到 1。
  线上排障可用 URL 覆盖，免发版：`?gl=low`（全关）/ `?gl=mid`（只关地面大气，保留天空大气）/ `?gl=full`（原样）。
  生效值可在控制台看 `window.__gisQuality`。改档位只影响观感（地球边缘的空气辉光），不影响瓦片与数据。
- **触控板捏合缩放（v1.8，2026-12-03）**：浏览器把触控板 pinch 合成为 `wheel + ctrlKey`，而 Cesium 的动作表按修饰键查找（`getInputAction(WHEEL, [CTRL])`），相机控制器只注册了无修饰键的 WHEEL，于是 ctrl+wheel 落空：地球不动、事件继续冒泡把整页缩放了。
  现在 `GlobeController.bindTrackpadPinch()` 截获 canvas 上的 ctrl+wheel，去掉 ctrlKey 后原样重投给 canvas，复用 Cesium 自己的缩放手感，并 `preventDefault()` 掉浏览器缩放。只在 canvas 上生效，指针在顶栏/面板上时浏览器缩放照旧。
- pnpm 12 需要在 `pnpm-workspace.yaml` 中用 `allowBuilds: {esbuild: true}` 放行 esbuild 构建脚本。
