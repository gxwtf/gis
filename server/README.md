# Guangxue GIS server

广学 GIS 的天气/地理数据代理 API（Node 26 + Express 4，ESM，零构建）。当前版本 **1.7.0**。

```bash
pnpm install --prod
node src/index.js            # 默认 127.0.0.1:3030
node scripts/build-geoindex.mjs   # 重新生成 src/data/cn-admin.json
node scripts/selftest.mjs    # 全量契约自测（需服务已启动）
```

- 依赖：仅 `express`、`compression`
- 缓存：进程内 Map + TTL + LRU(500)，上游失败回退 stale
- systemd：参考 `gxgis.service.example` 生成机器专用的 `gxgis.service`（已 gitignore），再执行 `systemctl restart gxgis`

## 端点（v1.3）

`/api/health` `/api/weather` `/api/radar` `/api/satellite` `/api/precip` `/api/geocode` `/api/reverse` `/api/climate` `/api/basemaps` `/api/contours`
`/api/borders?level=country|province`（原样 GeoJSON）`/api/config` `/api/ion-token`
`/api/field?var=temp|pressure|wind&bbox=lon1,lat1,lon2,lat2&step=3`（v1.3 实时气象场网格，契约默认 `step=3`，服务端未传时用 `4`）
`/api/layers`（v1.3 图层目录，GIBS 模板 + precip/satellite）

### /api/field（契约 v1.3 · G）

Open-Meteo 多坐标 `current` 一次取一片网格，返回 `ny` 行 × `nx` 列：**行 0 = 最南（lat1）、列 0 = 最西（lon1）**，
缺测为 `null`。契约默认 `bbox=73,15,136,55`、`step=3` → `nx=22, ny=14`；**服务端未传 `step` 时默认 `4`**
（`nx=16, ny=11`，按坐标计费时更省额度）。

- 一份 bundle 服务三个 var：一次上游请求同时取 `temperature_2m, pressure_msl, wind_speed_10m, wind_direction_10m`，
  缓存 key 为 `field-bundle:{bbox}:{step}`（20 分钟），`temp`/`pressure`/`wind` 只从这份数据里取值/换算，
  同一 `bbox+step` 的并发请求复用同一个 in-flight promise，只回源一次。
  每次冷启动约消耗 176~308 点额度（取决于 `step` 是 4 还是 3），20 分钟内复用。
- `step` 1.5~8；`nx*ny ≤ 900`；bbox 各轴跨度 ≤120°，经纬范围校验失败 → `400 BAD_REQUEST`
- 变量：`temp`（°C / 2 米气温）、`pressure`（hPa / 海平面气压）、`wind`（m/s / 10 米风速 + `u`/`v`）
- 风矢量：`u = -speed*sin(dir)`、`v = -speed*cos(dir)`（气象风向是「风来的方向」，北风 → `v<0`）
- `min`/`max` 忽略 `null`；缓存 20 分钟，上游失败且有旧值 → 旧值 + `stale:true`，无旧值 → `502 UPSTREAM_FAILED`
- 上游配额：Open-Meteo 免费额度按「坐标数/分钟」计（600），所以「一 var 一次回源」时连开气温/气压/风场
  必然 `429`；现在三个 var 共用一份 bundle，只花一份额度。上游 `429` 仍按 `Retry-After` 退避重试一次（≤15s），
  仍失败才报 502。

### /api/layers（契约 v1.3 · H）

返回可叠加栅格图层目录，共 10+ 条。**首次请求时并发 HEAD 探测每个 GIBS 模板**（`z=2` 的 `2/1/3`，HEAD 失败再用
`Range: bytes=0-0` 复核），不可用的图层不进目录；目录与探测结果缓存 6 小时，并发请求共用一次探测。
GIBS 模板的时间段一律是字面量 `default`（`/default/default/GoogleMapsCompatible_Level6/{z}/{y}/{x}.png`，
带具体日期会 404）；`satellite` 例外，沿用 v1.2 的「具体日期」模板（由 `/api/satellite` 每日滚动）。
`precip` 与 `satellite` 复用各自解析器与缓存，不额外打上游。
另有 3 条 `type:"field"` 的实时气象场条目（`field-temp` / `field-pressure` / `field-wind`）排在天气组最前，
它们没有 `template`/`maxLevel`，改用 `fieldVar`/`bbox`/`step`/`unit` 描述，前端据此调 `/api/field` 绘制等值面与风场箭头；
这三个 var 共用同一份 bundle，不额外花额度。

### /api/reverse（逆地理编码，v1.6）

`?lat=&lon=` → 坐标转中文地名。优先 Photon（街道级）；Photon 无结果或只给粗粒度时，
用 BigDataCloud（全球覆盖，`localityLanguage=zh-Hans`）兜底。
**本地政区索引（`cn-admin.json`）只在中国境内、且距最近政区中心 ≤30km 时才会兜底**，
避免外国地点被误报成「丹东市附近」。上游全部失败时返回坐标（`source:"coordinate"`），不编造地名。
返回字段：`name / displayName / city / district / state / country / countryCode / lat / lon / source`，缓存 1 小时。
**外文地名自动翻译**：外国地点的 `name / displayName` 由翻译服务译成简体中文，并附加
`originalName / originalDisplayName / translated / language` 字段；原文保留供前端展示。
中国境内地址不做翻译。地名搜索 `/api/geocode` 的外国结果同样会译成中文。

### 外文地名翻译（v1.7）

- 主通道：OpenAI 兼容接口（`LLM_API_BASE` / `LLM_API_KEY`），模型默认 `deepseek-v4.1-flash`，批量翻译（一次请求译整组地名）。
- 回退：MyMemory 翻译 API（按国家/文字选择源语言，拉丁文字走英语源语言）；再失败则用 BigDataCloud 的中文行政区名；全部失败原样返回。
- 翻译结果进程内缓存 30 天（LRU 3000 条）。环境变量：`LLM_API_BASE` / `LLM_API_KEY` / `LLM_MODEL`（不配置则自动跳过 LLM 通道）。

### /api/contours（全球等高线瓦片，v1.7）

- 数据：GMT `earth_relief_01m_g`（SRTM15+ v2.7，1 弧分全球网格，覆盖 90°S–90°N），由
  `python3 scripts/fetch-dem.py` 下载 72 块 JP2 并拼成 `src/data/dem/earth_relief_01m.bin`
  （21601 × 10801 int16，约 466MB；存储为 0.5m 单位，行 0 = 北纬 90°）。元数据见同目录 `meta.json`。
  生成的 `.bin` 体积过大，已被 `.gitignore` 忽略，克隆后按需运行该脚本生成。
- `GET /api/contours/{z}/{x}/{y}.png`：墨卡托 XYZ 瓦片，256×256 透明 PNG；首次请求时惰性载入 DEM。
  按缩放自适应等高距（z0–2: 1000m，z3–4: 500m，z5–6: 250m，z7–11: 200m），每 5 条主曲线加粗；
  海面以下每 5 倍间距画蓝色等深线。超过 z11 返回 1×1 透明占位。
- 内存 LRU 缓存 1024 块瓦片；响应 `Cache-Control: public, max-age=604800`。
- `GET /api/contours/meta` 返回 DEM 是否就绪、最大级别、瓦片尺寸。
- 前端在选中「等高线地形图」底图时自动叠加该图层；相机高度低于 45km（城市级，Esri 底图自带等高线）时隐藏。

### /api/climate（长期平均气候，v1.6）

`?lat=&lon=` → Open-Meteo Climate API（模型 `MRI_AGCM3_2_S`）1991–2020 年 30 年逐日数据聚合：

- 请求坐标先吸附到 0.25° 网格，进程内缓存 **30 天**，同一格点只回源一次（并发共用 in-flight）。
- 返回 `months[12]`（`month` 1–12、`temperature` 月平均气温 °C、`precipitation` 月平均降水量 mm/月）、
  `annual`（年均温 °C、年降水量 mm）、`period`（1991–2020，30 年）、`location`（含模型格点 `gridLat/gridLon`）。
- 月均温 = 该月所有有效日均温的平均；月降水 = 逐年该月降水总量（至少 25 天有效才计入）的平均。
- 非法经纬度 → `400 BAD_REQUEST`；上游失败无旧缓存 → `502 UPSTREAM_FAILED`，有旧值则回退 stale。

### /api/basemaps（v1.6）

`opentopomap`（「等高线地形图」）的瓦片地址已改为 Esri `World_Topo_Map`
（`server.arcgisonline.com`）；原 `tile.opentopomap.org` 在境内 DNS 污染/超时不可达。
`id` 保持 `opentopomap` 以兼容已保存的底图偏好。

## 配置项

| 变量 | 默认 | 作用 |
| --- | --- | --- |
| `PORT` | `3030` | 监听端口（仅 127.0.0.1，前面有 nginx） |
| `CESIUM_ION_TOKEN` | 空 | Cesium Ion 访问令牌，用于地形与 3D 建筑 |
| `GIS_TERRAIN` | `0` | 置 `1` 开启全球地形（Cesium World Terrain） |
| `GIS_BUILDINGS` | `0` | 置 `1` 开启 OSM 3D 建筑（Cesium OSM Buildings） |

示例见 `.env.example`。`.env` 已被 `.gitignore` 忽略，**不要把真 token 提交进仓库**。
若不使用 `.env`，也可写进 systemd：

```ini
Environment=CESIUM_ION_TOKEN=eyJhb...
Environment=GIS_TERRAIN=1
Environment=GIS_BUILDINGS=1
```
改完 `sudo systemctl daemon-reload && sudo systemctl restart gxgis`。

## 怎么开地形 / 3D 建筑

1. 到 <https://ion.cesium.com/tokens> 建一个 token；生产环境建议在 token 设置里把
   **Allowed URLs** 限制为 `https://gis.gxwtf.cn`（以及本地调试域名），这样即使 token 下发到浏览器也不会被别站盗用。
2. 复制 `.env.example` 为 `.env` 并填入 `CESIUM_ION_TOKEN=...`（`.env` 已被 gitignore）；或在 `gxgis.service` 中用 `Environment=` / `EnvironmentFile=` 注入。
3. 需要地形就加 `GIS_TERRAIN=1`，需要 3D 建筑就加 `GIS_BUILDINGS=1`（可只开其一）。
4. `sudo systemctl daemon-reload && sudo systemctl restart gxgis`。
5. 验证：`curl -s 127.0.0.1:3030/api/config` 应看到
   `{"ionTokenPresent":true,"terrainEnabled":true,"buildingsEnabled":true,...}`；
   令牌本身只在 `GET /api/ion-token` 下发，前端仅在 `ionTokenPresent:true` 时才请求它。
6. 前端刷新页面即可看到地形/建筑；关掉时把对应变量改回 `0` 并重启。

> `ionTokenPresent` 只回布尔值，`/api/config` **绝不返回 token**；`/api/ion-token` 在未配置 token 时返回 `404 NOT_CONFIGURED`。

## 边界数据

`GET /api/borders?level=country` 代理阿里 DataV `100000_full.json`（省级 34 条），
`?level=province` 代理 `100000.json`（仅国界轮廓）。返回原样 GeoJSON（非统一信封），
带 `Cache-Control: public, max-age=86400` 与 `X-GIS-Data-Source: aliyun-datav`，进程内缓存 24h。
上游失败 → `502 UPSTREAM_FAILED`；`level` 非法 → `400 BAD_REQUEST`。

## 城市数据包（v1.4）

- `GET /api/city/beijing/layers` 图层目录；`GET /api/city/beijing/:layer` 原始 GeoJSON。
- 数据由 `node scripts/fetch-city-data.mjs`（`pnpm fetch:city`）生成，落在 `src/data/city/beijing/*.geojson`，启动时读入内存。
- 契约见 `docs/API-CONTRACT-v1.4.md`；人口只取可核实来源，缺数据写 `population: null / populationSource: "待补"`。
