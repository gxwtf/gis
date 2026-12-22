# 广学 GIS（Guangxue GIS）

类似 Google Earth 的 3D 地球 + 实时气象图层，挂在 gxwtf.cn 体系下。

- 线上：**https://gis.gxwtf.cn/**
- 源码：本仓库（`server/` Node API，`web/` Cesium 前端）
- 设计：[DESIGN.md](DESIGN.md) ／ 接口：[docs/API-CONTRACT.md](docs/API-CONTRACT.md)

## 架构

```
浏览器 CesiumJS ──静态资源──> nginx:443 (root=web/dist)
      └── /api/* ──> 127.0.0.1:3030 (gxgis.service, Express)
                          ├─ Open-Meteo     天气 / 空气质量
                          ├─ RainViewer     降水雷达
                          ├─ NASA GIBS      卫星云图
                          ├─ 阿里 DataV     行政区划边界 / 地名索引
                          └─ Photon         冷门地名兜底
```

## 功能

- 3D 地球（Cesium），卫星影像 / 街道 / OSM 底图切换
- 降水雷达时间轴（最近 2 小时 + 30 分钟预报，10 分钟一帧）
- 卫星云图（NASA GIBS VIIRS 真彩）、省市边界、地名注记图层
- 点选任意位置 → 实况 + 48 小时 + 7 天预报 + 空气质量
- 点选任意位置 → 长期平均气候（1991–2020 逐月平均气温 / 降水量）
- 外国地名自动翻译为简体中文（逆地理 + 搜索候选），保留原文可查看
- 「等高线地形图」底图在大尺度下叠加服务器 DEM 实时渲染的全球等高线
- 地名搜索（本地政区索引优先）、经纬度跳转、城市快捷栏、截图

## 本地开发

```bash
# 后端：按需复制环境变量模板并填写（.env 已被 gitignore）
cd server && cp .env.example .env && pnpm install
node --env-file-if-exists=.env src/index.js          # 默认 127.0.0.1:3030

# 前端
cd web && pnpm install && pnpm dev                    # 默认走 http://127.0.0.1:5173，代理 /api 到 3030
pnpm build                                            # 产物 dist/
```

## 部署

```bash
# 后端
cd server && pnpm install --prod
# 参考 gxgis.service.example 按实际用户与目录生成 gxgis.service（已 gitignore），再交给 systemd 托管
```

```bash
# 前端：构建产物 web/dist/ 由 nginx 等静态服务器托管，/api/ 反代到后端 127.0.0.1:3030
cd web && pnpm install && pnpm build
```

- 环境变量（Cesium Ion token、LLM API key 等）只通过 `.env` 或 systemd 环境注入，不提交仓库；清单见 `server/.env.example`。
- 地形 DEM 数据文件体积约 466MB，已被 gitignore，按需运行 `python3 server/scripts/fetch-dem.py` 生成。
- 如需零停机切换前端，可使用 `sh scripts/deploy-web.sh`（先构建到 `.build-tmp` 再整体替换 `dist`）。
- 站点使用 HTTPS 时，请为 `/cesium/` 下的 `.wasm`、`.json` 资源配置正确的 MIME 与缓存。

## 运维

```bash
systemctl status gxgis
journalctl -u gxgis -n 50 --no-pager
curl -s https://gis.gxwtf.cn/api/health
node server/scripts/selftest.mjs        # 37 项契约自测（默认打 127.0.0.1:3030）
node server/scripts/build-geoindex.mjs  # 重建 cn-admin.json（地理索引）
```

## 已知限制

- **在软件渲染的 WebView 里会黑屏/卡住**（例如 Minis 内置浏览器）：Cesium 拿不到 GPU 时会整页无响应，属环境问题，真机 Safari / Chrome 正常

- 无 Cesium Ion token → 无地形起伏与 3D 建筑；设置 `CESIUM_ION_TOKEN` 后前端会自动启用
- 地理索引只到市级（直辖市到区），冷门地名靠 Photon；外国地名会自动译成简体中文并保留原文
- 全球等高线来自 1 弧分 DEM（约 1.8km），城市级细部仍以 Esri 地形底图自带的等高线为准
- 台湾省无 DataV 下级数据，索引只有省级
- 缓存为进程内，重启即冷启动（weather 约 1.1s）
- **雷达「预报」帧看上游心情**：RainViewer 的 `radar.nowcast` 经常返回空数组，此时时间轴只有实况帧；后端合并逻辑已在，上游一恢复自动出现
- 省界走 `/api/borders`（后端缓存 24h，582KB），不再让浏览器直连阿里 DataV
- 地形 / 3D 建筑需 `CESIUM_ION_TOKEN`（+ `GIS_TERRAIN=1` / `GIS_BUILDINGS=1`），未配置时静默使用椭球
